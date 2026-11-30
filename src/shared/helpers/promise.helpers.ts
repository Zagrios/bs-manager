import { isFunction } from "./function.helpers";

export type AllSettledHelperOptions = {
    keepStructure?: boolean;
    removeFalsy?: boolean;
};

export async function allSettled<T>(promises: Promise<T>[], options?: AllSettledHelperOptions): Promise<T[]> {
    const settledPromises = await Promise.allSettled(promises);
    if (options?.keepStructure) {
        return settledPromises.map(p => (p.status === "fulfilled" ? p.value : null));
    }

    return settledPromises.reduce((acc, p) => {
        if (p.status === "fulfilled") {
            if (options?.removeFalsy && !p.value) {
                return acc;
            }
            acc.push(p.value);
        }
        return acc;
    }, []);
}

export function isPromise(value: any): value is Promise<unknown> {
    if(!value) { return false; }
    if(!value.then) { return false; }
    if(!isFunction(value.then)) { return false; }
    return true;
}

/**
 * Calls fn for each item, one at a time: each call starts once the previous one has resolved, as in a
 * for...of loop with await. Rejects with the first error, without calling fn for the items after it.
 */
export function forEachSequential<T>(items: Iterable<T>, fn: (item: T) => Promise<void>): Promise<void> {
    let chain = Promise.resolve();
    for (const item of items) {
        chain = chain.then(() => fn(item));
    }
    return chain;
}

/** Whether test resolves true for one of the items, testing one at a time and none after the first true. */
export async function someSequential<T>(items: readonly T[], test: (item: T) => Promise<boolean>, from = 0): Promise<boolean> {
    if (from >= items.length) { return false; }
    return (await test(items[from])) || someSequential(items, test, from + 1);
}
