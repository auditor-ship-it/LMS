import { uploadFileToDrive } from '../api/upload.api.js';

/** `attach`/`field`/`rowNum` — see upload.api.js's own doc comment. */
export async function uploadStageFile(payload, attachTo) {
  return uploadFileToDrive({ ...payload, ...(attachTo || {}) });
}
