// The WebKit tests' hold on the in-memory backend in the page (src/backend/memory/boot.ts).
//
// Like `page.evaluate`'s, the functions given here run in the page: they're sent as their
// source, so they use only what they're given, never anything from around them here.

import type { Page } from "@playwright/test";
import type { Memory, Vault } from "../src/backend/memory";

/**
 * Has the in-memory backend run `fn` on its Vault before it answers its first call, with `arg`.
 * Call it before `page.goto`; seeds run in the order they were given, on every load.
 */
export async function seed<A = undefined>(page: Page, fn: (vault: Vault, arg: A) => void, arg?: A): Promise<void> {
  await page.addInitScript((seed) => {
    const w = window as unknown as { __backendSeeds?: unknown[] };
    (w.__backendSeeds ??= []).push(seed);
  }, { fn: fn.toString(), arg });
}

/** Runs `fn` on the in-memory backend in the page (its `vault`, `log`, `calls`…), with `arg`, and gives what it returns. */
export async function onBackend<R, A = undefined>(page: Page, fn: (backend: Memory, arg: A) => R | Promise<R>, arg?: A): Promise<R> {
  return page.evaluate(({ fn, arg }) => {
    const backend = (window as unknown as { __backend?: Memory }).__backend;
    if (!backend) throw new Error("The page has no in-memory backend: is Vite in e2e mode?");
    return (new Function(`return (${fn})`)() as (backend: Memory, arg: unknown) => R | Promise<R>)(backend, arg);
  }, { fn: fn.toString(), arg: arg as unknown }) as Promise<R>;
}
