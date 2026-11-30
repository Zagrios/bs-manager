import { Observable, Subject } from "rxjs";
import { requestServiceDownloader } from "main/services/bs-arm64/bs-arm64-download";
import { Progression } from "main/helpers/fs.helpers";

jest.mock("main/services/request.service", () => ({ RequestService: { getInstance: jest.fn() } }));

describe("requestServiceDownloader", () => {
    let progress: Subject<Progression<string>>;
    let unsubscribed: boolean;
    const request = {
        downloadFile: jest.fn(() => new Observable<Progression<string>>(subscriber => {
            const subscription = progress.subscribe(subscriber);
            return () => {
                unsubscribed = true;
                subscription.unsubscribe();
            };
        })),
    };

    beforeEach(() => {
        jest.useFakeTimers();
        progress = new Subject();
        unsubscribed = false;
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it("reports progress and resolves when the download completes", async () => {
        const seen: number[] = [];
        const done = requestServiceDownloader(request, { stallMs: 1000 })("https://x/a", "/tmp/a", current => seen.push(current));
        progress.next({ current: 10, total: 100 });
        jest.advanceTimersByTime(900);
        progress.next({ current: 100, total: 100 });
        jest.advanceTimersByTime(900);
        progress.complete();
        await expect(done).resolves.toBeUndefined();
        expect(seen).toEqual([10, 100]);
    });

    it("fails and stops a download that receives nothing for a while", async () => {
        const done = requestServiceDownloader(request, { stallMs: 1000 })("https://x/a", "/tmp/a");
        progress.next({ current: 10, total: 100 });
        jest.advanceTimersByTime(1001);
        await expect(done).rejects.toThrow("no data received for 1 s");
        expect(unsubscribed).toBe(true);
    });

    it("passes on download errors", async () => {
        const done = requestServiceDownloader(request, { stallMs: 1000 })("https://x/a", "/tmp/a");
        progress.error(new Error("404"));
        await expect(done).rejects.toThrow("404");
    });
});
