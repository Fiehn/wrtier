// The backend's adapter in e2e mode, where Playwright's WebKit tests run the app
// (vite.config.ts): the in-memory backend, booted on the page's window before the app's own
// code runs (./boot.ts).

import { boot, type E2eWindow } from "./boot";

const memory = boot(window as unknown as E2eWindow);

export default memory;
