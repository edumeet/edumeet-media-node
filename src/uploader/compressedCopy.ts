/**
 * A staged file compressed for its upload is written next to it under this
 * suffix and removed after the upload. No staged file ends in it, so a copy
 * left by a crash is never taken for samples; `ObserverService.prepareStore`
 * removes it.
 */
export const COMPRESSED_COPY_SUFFIX = '.gz-upload';
