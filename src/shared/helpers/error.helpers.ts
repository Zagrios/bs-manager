import { isPromise } from "./promise.helpers";

type TryitReturn<Return> = Return extends Promise<any> ? Promise<{ error: Error | null, result: Awaited<Return> | null }> : { error: Error | null, result: Return | null };

export function tryit<Return>(func: () => Return): TryitReturn<Return> {
    try {
        const result = func();

        if(isPromise(result)){
            return result
                .then((value) => ({ error: null as null, result: value }))
                .catch((err) => ({ error: err instanceof Error ? err : new Error(`${err}`), result: null as null })) as Return extends Promise<any>
                ? Promise<{error: Error, result: undefined} | {error: undefined, result: Awaited<Return>}>
                : {error: Error, result: undefined} | {error: undefined, result: Return};
        }

        return { error: undefined, result } as TryitReturn<Return>;

    } catch (err) {
        return { error: err, result: undefined } as TryitReturn<Return>;
    }
}

/**
 * What went wrong, for a log line or an error message: the message of an Error (or of anything with
 * a string message), else the value itself, with objects as JSON rather than "[object Object]".
 */
export function errorMessage(error: unknown): string {
    const message = (error as { message?: unknown } | null | undefined)?.message;
    if (typeof message === "string") { return message; }
    if (typeof error === "string") { return error; }
    if (error !== null && typeof error === "object") {
        try {
            return JSON.stringify(error);
        } catch {
            return Object.prototype.toString.call(error);
        }
    }
    return String(error as number | boolean | bigint | symbol | undefined | null);
}
