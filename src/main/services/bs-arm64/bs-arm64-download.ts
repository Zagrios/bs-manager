import { RequestService } from "../request.service";
import { Downloader } from "./unity-fetch";

// A download that receives nothing for this long has stalled: it fails, so the launch goes on
// (as x64) instead of waiting forever for the ~500 MB Unity package
export const DOWNLOAD_STALL_MS = 60_000;

/**
 * The Downloader BSManager uses for the runtime and the Unity packages: RequestService's file
 * download, failing when no data arrives for `stallMs`.
 */
export function requestServiceDownloader(
    request: Pick<RequestService, "downloadFile"> = RequestService.getInstance(),
    { stallMs = DOWNLOAD_STALL_MS } = {},
): Downloader {
    return (url, dest, onProgress) => new Promise<void>((resolve, reject) => {
        let watchdog: NodeJS.Timeout | undefined;
        const stop = () => {
            clearTimeout(watchdog);
            subscription.unsubscribe();
        };
        const restartWatchdog = () => {
            clearTimeout(watchdog);
            watchdog = setTimeout(() => {
                stop();
                reject(new Error(`no data received for ${Math.round(stallMs / 1000)} s`));
            }, stallMs);
        };
        const subscription = request.downloadFile(url, dest).subscribe({
            next: progress => {
                restartWatchdog();
                onProgress?.(progress.current, progress.total);
            },
            error: error => {
                clearTimeout(watchdog);
                reject(error);
            },
            complete: () => {
                clearTimeout(watchdog);
                resolve();
            },
        });
        if (!subscription.closed) {
            restartWatchdog();
        }
    });
}
