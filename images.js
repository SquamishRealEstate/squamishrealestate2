const { google } = require("googleapis");
const axios = require("axios");
const sharp = require("sharp");
const { Readable } = require("stream");
const fs = require("fs").promises;
require("dotenv").config({ path: [".env.local", ".env"] });

// ------------------------------------
// Configuration & Auth
// ------------------------------------
const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
);

oauth2Client.setCredentials({
  refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
});

const drive = google.drive({ version: "v3", auth: oauth2Client });
const accessToken = process.env.BRIDGE_API_TOKEN;

// Legacy JPG roots are kept only to disambiguate the WebP folders by parent.
const PARCELS_ROOT_FOLDER_ID = "1dZnLEUjDYm7JiUNu3pJyKiyPlCOXWHm1";
const STRATA_ROOT_FOLDER_ID = "1OHeWfV64XGXc_cZwXxu0sHReVm4hioVr";

// WebP roots are resolved by name at runtime (see storeImagesInDrive) and must
// live directly inside the "Squamish Real Estate" Drive folder. They are never
// auto-created: a missing folder means a sharing/location problem, and guessing
// a location is what scattered listings into duplicate trees in the past.
let parcelsWebpRootId = null;
let strataWebpRootId = null;

// Listings with permanently dead source media (e.g. R2873613: all 22 media
// URLs return 403 from the CDN). They are not marked "synced" — the images
// genuinely don't exist — but they are skipped so every run stops re-fetching
// dead links. Extend/override with the SKIP_LISTING_IDS env var (comma-separated).
const SKIP_LISTING_IDS = new Set(
  (process.env.SKIP_LISTING_IDS || "R2873613")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean),
);

// Split freshly-fetched listings into processable vs known-dead-media skips.
function partitionListings(raws) {
  const skipped = raws.filter((raw) =>
    SKIP_LISTING_IDS.has(String(raw.ListingId)),
  );
  const processable = raws.filter(
    (raw) => !SKIP_LISTING_IDS.has(String(raw.ListingId)),
  );
  return { processable, skipped };
}

async function findDriveFiles(q) {
  const res = await withRetry(() =>
    drive.files.list({
      q,
      fields: "files(id,name,parents,mimeType)",
      pageSize: 100,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    }),
  );
  return res.data.files || [];
}

// Pure selection logic: the WebP root must live directly inside the
// "Squamish Real Estate" root. A same-named folder anywhere else is a leftover
// from an earlier mis-run and is an explicit error, never silently picked.
function selectWebpRootFolder(desiredName, visibleFolders, expectedParentId) {
  const candidates = visibleFolders.filter(
    (f) =>
      f.mimeType === "application/vnd.google-apps.folder" &&
      f.name.trim().toLowerCase() === desiredName.trim().toLowerCase(),
  );
  const matches = candidates.filter((c) =>
    (c.parents || []).includes(expectedParentId),
  );

  if (matches.length === 1) return matches[0];

  if (matches.length > 1) {
    throw new Error(
      `Multiple '${desiredName}' folders live directly inside the 'Squamish Real Estate' root: ${matches
        .map((m) => m.id)
        .join(", ")}. Remove the duplicate and re-run.`,
    );
  }

  const strays = candidates.filter(
    (c) => !(c.parents || []).includes(expectedParentId),
  );
  const strayDetail = strays.length
    ? ` Same-named folders exist OUTSIDE the root (leftovers from earlier mis-runs, do NOT use them): ${strays
        .map((c) => `${c.id} (parent ${(c.parents || []).join("|") || "unknown"})`)
        .join(", ")}.`
    : "";
  throw new Error(
    `WebP root folder '${desiredName}' not found directly inside 'Squamish Real Estate' (id ${expectedParentId}) or not shared with the sync account.${strayDetail}`,
  );
}

async function resolveRootFolderId(desiredName, squamishRootId) {
  const visible = await findDriveFiles(
    `name contains '${escapeDriveQuery(desiredName)}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
  );

  try {
    const pick = selectWebpRootFolder(desiredName, visible, squamishRootId);
    console.log(`Resolved WebP root '${desiredName}' -> folder id ${pick.id}`);
    return pick.id;
  } catch (err) {
    // Diagnostics: show what WebP-ish folders exist and what the legacy roots contain
    console.log(
      `WebP folders visible to this account: ${visible.map((f) => `'${f.name}' (id ${f.id})`).join(", ") || "NONE"}`,
    );
    for (const [label, legacyId] of [
      ["Parcels", PARCELS_ROOT_FOLDER_ID],
      ["Strata", STRATA_ROOT_FOLDER_ID],
    ]) {
      try {
        const kids = (
          await findDriveFiles(`'${legacyId}' in parents and trashed=false`)
        ).filter((k) => k.mimeType === "application/vnd.google-apps.folder");
        console.log(`${label} root folder children: ${kids.map((k) => `'${k.name}'`).join(", ") || "(none)"}`);
      } catch (e) {
        console.log(`${label} root children: <error: ${e.message}>`);
      }
    }
    throw new Error(
      `${err.message} Share the folder that lives directly under 'Squamish Real Estate' with the sync account (Editor) and re-run.`,
    );
  }
}

// ------------------------------------
// 1. Local Database (Speed Boost & Write-Safe)
// ------------------------------------
const DB_FILE = "./synced_mls_webp.json";
let syncedListings = new Set();
let isWritingDB = false;

async function loadLocalDatabase() {
  try {
    const data = await fs.readFile(DB_FILE, "utf-8");
    const parsed = JSON.parse(data);
    syncedListings = new Set(parsed);
    console.log(
      `📁 Loaded ${syncedListings.size} previously synced listings from local DB.`,
    );
  } catch (err) {
    console.log("No local database found. Creating a new one...");
    await fs.writeFile(DB_FILE, JSON.stringify([]));
  }
}

// Atomic write (temp file + rename) so a mid-write crash can't corrupt the DB
async function saveDB() {
  const tmp = `${DB_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify([...syncedListings], null, 2));
  // Windows can hold a brief lock on the target (AV scan, indexer) — retry the
  // rename instead of failing the whole sync.
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, DB_FILE);
      return;
    } catch (err) {
      if (attempt >= 5) throw err;
      await wait(1000);
    }
  }
}

async function markAsSynced(mlsNumber) {
  syncedListings.add(String(mlsNumber));

  // Prevent file corruption if both tracks try to save at the exact same millisecond.
  if (isWritingDB) return;

  isWritingDB = true;
  try {
    await saveDB();
  } catch (err) {
    console.error("Failed to write to DB:", err);
  } finally {
    isWritingDB = false;
  }
}

// ------------------------------------
// 2. Promise Cache (Fixes Race Conditions)
// ------------------------------------
const folderCache = new Map();

function getOrCreateFolderCached(folderName, parentId) {
  const cacheKey = `${parentId}_${folderName}`;

  if (folderCache.has(cacheKey)) {
    return folderCache.get(cacheKey);
  }

  const folderPromise = (async () => {
    const res = await withRetry(() =>
      drive.files.list({
        q: `name='${escapeDriveQuery(folderName)}' and '${parentId}' in parents and trashed=false`,
        fields: "files(id,name)",
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      }),
    );

    if (res.data.files.length) {
      return res.data.files[0].id;
    }

    const folder = await withRetry(() =>
      drive.files.create({
        requestBody: {
          name: folderName,
          mimeType: "application/vnd.google-apps.folder",
          parents: [parentId],
        },
        fields: "id",
        supportsAllDrives: true,
      }),
    );

    console.log(`Created folder: ${folderName}`);
    return folder.data.id;
  })();

  folderCache.set(cacheKey, folderPromise);
  return folderPromise;
}

// ------------------------------------
// 3. Helpers & Retry Logic
// ------------------------------------
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetry(apiCall, retries = 5, delay = 2000, isRetryable) {
  for (let i = 0; i < retries; i++) {
    try {
      return await apiCall();
    } catch (err) {
      // Some errors are deterministic (e.g. 403 AccessDenied on a dead media
      // link) — isRetryable lets the caller bail out immediately instead.
      if (isRetryable && !isRetryable(err)) throw err;
      if (i === retries - 1) throw err;
      const raw = err.response?.data;
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : raw
          ? typeof raw === "string"
            ? raw
            : JSON.stringify(raw)
          : "";
      const detail = text ? ` | ${text.slice(0, 200)}` : "";
      console.warn(
        `API Error. Retrying in ${delay / 1000}s... (${err.message}${detail})`,
      );
      await wait(delay);
      delay *= 2; // exponential backoff: 2s, 4s, 8s, 16s...
    }
  }
}

function chunkArray(array, size) {
  const chunked = [];
  for (let i = 0; i < array.length; i += size) {
    chunked.push(array.slice(i, i + size));
  }
  return chunked;
}

function cleanStreetName(street) {
  if (!street) return "";
  const firstWord = street.trim().replace(/\s+/g, " ").split(" ")[0];
  return firstWord.charAt(0).toUpperCase() + firstWord.slice(1).toLowerCase();
}

// Drive query strings require ' and \ to be escaped (e.g. street "Bill's")
function escapeDriveQuery(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

// ------------------------------------
// 4. Image Uploader
// ------------------------------------
async function uploadPropertyImages(
  address,
  imageUrls,
  mlsNumber,
  propertyType,
) {
  let streetName, propertyFolder, rootFolderId;

  if (propertyType === "strata") {
    streetName = cleanStreetName(address[2]);
    propertyFolder = address[0]
      ? `${address[0]}-${address[1]}-${streetName}`
      : `${address[1]}-${streetName}`;
    rootFolderId = strataWebpRootId;
  } else {
    streetName = cleanStreetName(address[1]);
    propertyFolder = `${address[0]}-${streetName}`;
    rootFolderId = parcelsWebpRootId;
  }

  const streetFolderId = await getOrCreateFolderCached(
    streetName,
    rootFolderId,
  );
  const photosFolderId = await getOrCreateFolderCached(
    "Photos",
    streetFolderId,
  );
  const propertyFolderId = await getOrCreateFolderCached(
    propertyFolder,
    photosFolderId,
  );
  const mlsFolderId = await getOrCreateFolderCached(
    String(mlsNumber),
    propertyFolderId,
  );

  // Skip photos already uploaded on a previous (possibly interrupted) run
  const existingRes = await withRetry(() =>
    drive.files.list({
      q: `'${mlsFolderId}' in parents and trashed=false`,
      fields: "files(name)",
      pageSize: 1000,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    }),
  );
  const existingNames = new Set(
    (existingRes.data.files || []).map((f) => f.name),
  );

  // Upload images in batches of 5 to stay under Google Drive per-user rate limits
  const imageBatches = chunkArray(imageUrls, 5);
  let attempted = 0;
  let uploaded = 0;
  let failed = 0;

  for (const batch of imageBatches) {
    const uploadPromises = batch.map(async (url) => {
      const rawName = url.split("/").pop().split("?")[0] || "photo";
      const baseName = rawName.replace(/\.(jpe?g|png|gif|bmp|tiff?)$/i, "");
      const fileName = `${baseName}.webp`;

      if (existingNames.has(fileName)) return;

      attempted++;
      try {
        // Download: retry network issues, but fail fast on 403/404 — dead
        // media links (S3 AccessDenied) never succeed on retry.
        const response = await withRetry(
          () => axios.get(url, { responseType: "arraybuffer" }),
          5,
          2000,
          (err) => ![403, 404].includes(err.response?.status),
        );
        const webpBuffer = await sharp(response.data)
          .webp({ quality: 80 })
          .toBuffer();
        // Upload: full retry/backoff (Drive 403s are rate limits, which recover)
        await withRetry(() =>
          drive.files.create({
            requestBody: { name: fileName, parents: [mlsFolderId] },
            media: {
              mimeType: "image/webp",
              body: Readable.from([webpBuffer]),
            },
            supportsAllDrives: true,
          }),
        );
        uploaded++;
      } catch (err) {
        failed++;
        console.error(`Permanent upload failure for ${url}:`, err.message);
      }
    });

    await Promise.all(uploadPromises);
  }

  // If nothing uploaded, something systemic is wrong — don't mark as synced.
  if (attempted > 0 && uploaded === 0) {
    throw new Error(
      `All ${attempted} image uploads failed for MLS ${mlsNumber}`,
    );
  }

  if (failed > 0) {
    console.warn(
      `Partial failure for ${mlsNumber}: ${failed}/${attempted} images failed (missing ones retry on next run)`,
    );
  }

  console.log(`Completed: ${mlsNumber}`);
}

// ------------------------------------
// 5. Fetch Bridge Data
// ------------------------------------
const fields = [
  "StreetNumber",
  "StreetName",
  "StreetSuffix",
  "ListingId",
  "Media",
];
const strataFields = [
  "StreetNumber",
  "StreetName",
  "StreetSuffix",
  "UnitNumber",
  "ListingId",
  "Media",
];

async function fetchFromBridge(structureType, selectedFields) {
  const fieldsQuery = selectedFields.join(",");
  let listings = [];
  let skip = 0;

  while (true) {
    // Note: Adjust the MLSAreaMajor or ListAgent filters here if you need to scope the query down
    let url =
      structureType === "Multi Family"
        ? `https://api.bridgedataoutput.com/api/v2/OData/bcres/Property?access_token=${accessToken}&$filter=StructureType eq 'Multi Family' and MLSAreaMajor eq 'Squamish'&$select=${fieldsQuery}&$top=200&$skip=${skip}`
        : `https://api.bridgedataoutput.com/api/v2/OData/bcres/Property?access_token=${accessToken}&$filter=StructureType/any(a:a eq '${structureType}') and MLSAreaMajor eq 'Squamish'&$select=${fieldsQuery}&$top=200&$skip=${skip}`;

    const response = await withRetry(() => axios.get(url));
    const data = response.data.value;
    listings = listings.concat(data);

    if (data.length < 200) break;
    skip += 200;
  }

  return listings;
}

// ------------------------------------
// 6. Track Processing Logic
// ------------------------------------
async function processListingsCategory(configs, trackName) {
  console.log(`\n[${trackName}] Fetching data...`);

  const allFetchedData = await Promise.all(
    configs.map(async (config) => {
      const rawData = await fetchFromBridge(config.apiFilter, config.fields);
      return rawData.map((listing) => ({
        ...listing,
        _injectedPropertyType: config.type,
      }));
    }),
  );

  const combinedListings = allFetchedData.flat();
  const freshListings = combinedListings.filter(
    (raw) => !syncedListings.has(String(raw.ListingId)),
  );

  const { processable, skipped } = partitionListings(freshListings);
  if (skipped.length) {
    console.log(
      `\n[${trackName}] Skipping ${skipped.length} listing(s) with known-dead media: ${skipped
        .map((r) => r.ListingId)
        .join(", ")}`,
    );
  }
  const unProcessedListings = processable;

  console.log(
    `\n[${trackName}] Fetch complete. Found ${unProcessedListings.length} new listings.`,
  );

  if (unProcessedListings.length === 0) return;

  // Process 2 properties at a time per track (2 tracks => max 4 in parallel)
  const batches = chunkArray(unProcessedListings, 2);

  for (const batch of batches) {
    const batchPromises = batch.map(async (raw) => {
      try {
        const pType = raw._injectedPropertyType;

        let address =
          pType === "strata"
            ? [
                raw.UnitNumber,
                raw.StreetNumber,
                raw.StreetName,
                raw.StreetSuffix,
              ]
            : [raw.StreetNumber, raw.StreetName, raw.StreetSuffix];

        const imageUrls =
          raw.Media?.map((m) => m.MediaURL || m.Uri || m.Url).filter(Boolean) ||
          [];

        if (!imageUrls.length) {
          await markAsSynced(raw.ListingId);
          return;
        }

        await uploadPropertyImages(address, imageUrls, raw.ListingId, pType);
        await markAsSynced(raw.ListingId);
      } catch (err) {
        console.error(
          `[${trackName}] Failed property ${raw.ListingId}:`,
          err.message,
        );
      }
    });

    await Promise.all(batchPromises);
  }

  console.log(`\n[${trackName}] Finished processing.`);
}

// ------------------------------------
// 7. Main Execution (Two Parallel Tracks)
// ------------------------------------
// The WebP folders live directly inside the root "Squamish Real Estate" Drive
// folder. Resolution order: SQUAMISH_ROOT_FOLDER_ID env override → folder named
// exactly "Squamish Real Estate" → parent of the legacy Parcels folder. If none
// work, throw. Never fall back to the legacy Parcels folder itself — that is
// what recreated the WebP roots inside the legacy tree.
async function resolveSquamishRootId() {
  if (process.env.SQUAMISH_ROOT_FOLDER_ID) {
    console.log(
      `Using SQUAMISH_ROOT_FOLDER_ID override: ${process.env.SQUAMISH_ROOT_FOLDER_ID}`,
    );
    return process.env.SQUAMISH_ROOT_FOLDER_ID;
  }

  const named = (
    await findDriveFiles(
      "name contains 'Squamish Real Estate' and mimeType='application/vnd.google-apps.folder' and trashed=false",
    )
  ).filter((f) => f.name.trim().toLowerCase() === "squamish real estate");

  if (named.length === 1) {
    console.log(`Resolved 'Squamish Real Estate' root by name: ${named[0].id}`);
    return named[0].id;
  }
  if (named.length > 1) {
    throw new Error(
      `Multiple folders named 'Squamish Real Estate' are visible to the sync account: ${named
        .map((f) => f.id)
        .join(", ")}. Share only the real one, or set SQUAMISH_ROOT_FOLDER_ID to disambiguate.`,
    );
  }

  try {
    const res = await withRetry(() =>
      drive.files.get({
        fileId: PARCELS_ROOT_FOLDER_ID,
        fields: "parents",
        supportsAllDrives: true,
      }),
    );
    const parent = (res.data.parents || [])[0];
    if (parent) {
      console.log(
        `Resolved 'Squamish Real Estate' root via legacy Parcels parent: ${parent}`,
      );
      return parent;
    }
    console.warn("Legacy Parcels folder has no visible parent.");
  } catch (err) {
    console.warn(
      `Could not derive 'Squamish Real Estate' root from the legacy Parcels folder (${err.message}).`,
    );
  }

  throw new Error(
    "Could not resolve the 'Squamish Real Estate' root folder: no folder with that name is visible to the sync account and SQUAMISH_ROOT_FOLDER_ID is not set. Share the root folder (Viewer is enough) with the sync account, or set SQUAMISH_ROOT_FOLDER_ID, then re-run.",
  );
}

async function storeImagesInDrive() {
  try {
    await loadLocalDatabase();

    const about = await drive.about.get({ fields: "user" });
    console.log(`Google Drive account: ${about.data.user.emailAddress}`);

    const squamishRootId = await resolveSquamishRootId();

    parcelsWebpRootId = await resolveRootFolderId(
      "Parcels Webp 1",
      squamishRootId,
    );
    strataWebpRootId = await resolveRootFolderId(
      "Strata Webp 1",
      squamishRootId,
    );

    const parcelsConfigs = [
      { type: "detached", apiFilter: "Residential Detached", fields: fields },
      { type: "land", apiFilter: "Land Only", fields: fields },
      { type: "multifamily", apiFilter: "Multi Family", fields: fields },
    ];

    const strataConfigs = [
      {
        type: "strata",
        apiFilter: "Residential Attached",
        fields: strataFields,
      },
    ];

    console.log(
      "\n Starting Simultaneous Sync Tracks: Parcels (2) & Strata (2) => Total 4 properties processing at once...",
    );

    // RUN BOTH TRACKS AT THE EXACT SAME TIME
    await Promise.all([
      processListingsCategory(parcelsConfigs, "TRACK 1: PARCELS"),
      processListingsCategory(strataConfigs, "TRACK 2: STRATA"),
    ]);

    // One final save to guarantee nothing was missed during the write lock
    await saveDB();

    console.log("\nFULL SYNC COMPLETE");
  } catch (err) {
    console.error("Sync failed:", err.message);
    // Fail the CI run instead of exiting 0 with a hidden error
    process.exitCode = 1;
  }
}

// Execute the script when run directly (node images.js), not when required by tests
if (require.main === module) {
  storeImagesInDrive();
}

module.exports = {
  selectWebpRootFolder,
  resolveRootFolderId,
  resolveSquamishRootId,
  partitionListings,
  SKIP_LISTING_IDS,
};
