// The one table of how large an uploaded file may be. Each is what such a file normally weighs at most, and was
// measured to run inside the processing time one request gets on the free plan (10 ms). A file that is read or
// unpacked costs time for every MB; measure before raising a number. The pages show the same numbers, and
// scripts/check-upload-limits.mjs fails the build when they differ or a file-taking address has no limit.
const MB = 1024 * 1024;

export const UPLOAD_LIMITS = Object.freeze({
  logo: 2 * MB,
  cover: 5 * MB,
  proposal: 10 * MB,
  certificate: 2 * MB,
  receipt: 3 * MB,
  qris: 2 * MB,
});

export const megabytes = (bytes) => bytes / MB;
