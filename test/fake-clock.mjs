// Loaded into a server a test starts (node --import): the test moves the server's clock and fires its
// timers over the process's message channel, instead of waiting an hour for the hourly sweep.
//   { advance: ms }  Date.now() and new Date() move on
//   { fire: ms }     every setInterval of that period runs once
// Each message is answered with the periods set so far.
const RealDate = Date;
let ahead = 0;
globalThis.Date = class extends RealDate {
  constructor(...a) {
    if (a.length) super(...a);
    else super(RealDate.now() + ahead);
  }
  static now() {
    return RealDate.now() + ahead;
  }
};
const timers = new Map();
const real = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...a) => {
  timers.set(ms, [...(timers.get(ms) ?? []), () => fn(...a)]);
  return real(fn, ms, ...a);
};
process.on('message', ({ advance = 0, fire }) => {
  ahead += advance;
  for (const fn of (fire && timers.get(fire)) || []) fn();
  process.send({ timers: [...timers.keys()] });
});
process.channel?.unref();
