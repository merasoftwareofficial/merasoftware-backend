const path = require("path");
const archiver = require("archiver");
const updateRequestModel = require("../../models/updateRequestModel");
const GoogleDriveService = require("../../helpers/googleDriveService");
const { getDownloadableFiles } = require("../../helpers/orderUploadHistory");
const { assertCanReadUpload } = require("../../helpers/uploadAccess");

// Download every file of ONE upload attempt as a single zip.
//
// Serves the customer (their own upload) and the admin (any customer's) from this one
// route, so both sides get identical bytes under identical rules.
//
// Rebuilt rather than copied from the old app's downloadAllFiles.js, which had three
// problems this deliberately does not repeat:
//   1. its route carried no authToken at all — any id fetched anyone's files
//   2. it gated on assignDeveloperPermission, a developer system that does not exist here
//      (and which locked the customer out of their own upload)
//   3. it built its own Drive client instead of using GoogleDriveService
//
// Files are streamed straight from Drive into the archive, so nothing is written to disk
// (the old version staged every file in a temp directory and then cleaned it up).

let KEY_FILE_PATH;
if (process.env.NODE_ENV === "production" && process.env.GOOGLE_DRIVE_CREDENTIALS_PATH) {
  KEY_FILE_PATH = process.env.GOOGLE_DRIVE_CREDENTIALS_PATH;
} else {
  KEY_FILE_PATH = path.join(__dirname, "../../config/google-drive-credentials.json");
}

const FOLDER_NAME = "ClientUpdateFiles";

// Keep zip entry names unique and filesystem-safe; Drive allows names this does not.
const safeEntryName = (name, index) => {
  const base = String(name || `file-${index + 1}`).replace(/[\\/:*?"<>|]/g, "_");
  return base.trim() || `file-${index + 1}`;
};

const downloadUploadRequestZip = async (req, res) => {
  try {
    const { requestId } = req.params;

    const request = await updateRequestModel.findById(requestId).select("userId files").lean();
    if (!request) {
      return res.status(404).json({
        message: "Upload not found",
        error: true,
        success: false,
      });
    }

    const refusal = assertCanReadUpload(req, request.userId);
    if (refusal) return res.status(refusal.status).json(refusal.body);

    // Which files are fetchable is decided by the shared helper, not restated here — the
    // listing offers a download on exactly this answer, so the two cannot disagree.
    const files = getDownloadableFiles(request.files);

    if (files.length === 0) {
      return res.status(404).json({
        message: "No downloadable files in this upload",
        error: true,
        success: false,
      });
    }

    const driveService = new GoogleDriveService(KEY_FILE_PATH, FOLDER_NAME);

    // Pull every stream up front. Doing this before a single byte of response is written
    // means a Drive failure can still be reported as JSON; once the archive starts piping,
    // the status code is already sent and an error can only abort the download.
    const entries = [];
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      try {
        const stream = await driveService.getFileStream(file.driveFileId);
        entries.push({ stream, name: safeEntryName(file.originalName || file.filename, index) });
      } catch (error) {
        // One unreadable file must not lose the rest of the upload.
        console.error(`Skipping unreadable Drive file ${file.driveFileId}:`, error.message);
      }
    }

    if (entries.length === 0) {
      return res.status(502).json({
        message: "Files could not be read from storage",
        error: true,
        success: false,
      });
    }

    const archive = archiver("zip", { zlib: { level: 9 } });
    archive.on("error", (error) => {
      console.error("Archive error:", error);
      // Headers are already out by this point; destroying the socket is the only honest
      // signal left that the zip is incomplete.
      res.destroy(error);
    });

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename=uploaded-data-${requestId}.zip`);
    // The response stays open until the first download is saved: the admin screen re-reads its
    // count as soon as the zip arrives, and must not read it before this write.
    archive.pipe(res, { end: false });
    const drained = new Promise((resolve, reject) => {
      archive.once("end", resolve);
      archive.once("error", reject);
    });

    entries.forEach((entry) => archive.append(entry.stream, { name: entry.name }));
    await archive.finalize();
    await drained;

    // Only our team's finished download clears it, marks plan uploads Under Review, and fires
    // the unified upload.downloaded trigger once. A failed zip, repeat download, or client copy does not.
    if (req.userRole === "admin") {
      await require("../../helpers/uploadStatus").markUnderReviewOnDownload(requestId, req.userId)
        .catch((error) => console.error("Could not mark upload under review:", error.message));
      const claimed = await updateRequestModel.findOneAndUpdate(
        { _id: requestId, firstDownloadedAt: null },
        { $set: { awaitingFirstDownload: false, firstDownloadedAt: new Date() } },
        { new: true },
      ).select("_id userId updatePlanId title").lean()
        .catch((error) => {
          console.error("Could not record the first download:", error.message);
          return null;
        });
      if (claimed) {
        await require("../../helpers/actionEvents").uploadDownloaded(claimed, { downloadedBy: req.userId })
          .catch((error) => console.error("[action upload.downloaded]", error.message));
      }
    }
    res.end();
  } catch (error) {
    console.error("Error building upload zip:", error);
    if (res.headersSent) {
      return res.destroy(error);
    }
    return res.status(500).json({
      message: error.message || "Failed to download files",
      error: true,
      success: false,
    });
  }
};

module.exports = downloadUploadRequestZip;
