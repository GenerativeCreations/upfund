/**
 * The demo's switch. Only the demo entry point (src/demo/main.ts, which `pnpm demo` and
 * `upfund demo` run) arms it, with a direct call, in its own process. It is never read from the
 * environment, a file or a request, and nothing outside src/demo imports this directory: a normal
 * server has no code path that could arm it (test/demo.test.ts checks both).
 */
let armed = false;

export function armDemo() {
  armed = true;
}

export const demoArmed = () => armed;
