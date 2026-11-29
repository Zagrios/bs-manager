import { RequestService } from "../request.service";
import { Downloader } from "./unity-fetch";

/** The Downloader BSManager uses for the Unity packages: RequestService's file download. */
export function requestServiceDownloader(request: Pick<RequestService, "downloadFile"> = RequestService.getInstance()): Downloader {
    return (url, dest, onProgress) => new Promise<void>((resolve, reject) => {
        request.downloadFile(url, dest).subscribe({
            next: progress => onProgress?.(progress.current, progress.total),
            error: reject,
            complete: resolve,
        });
    });
}
