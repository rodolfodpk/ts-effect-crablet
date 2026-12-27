// A small program for test-process.test.ts: it says it is ready, counts, and says goodbye when it is asked to stop.
if (process.argv[2] === "fail") {
  console.error("cannot start");
  process.exit(3);
}
// Before it says it is ready: a signal sent at once must find someone listening.
process.on("SIGTERM", () => {
  console.log("goodbye");
  process.exit(0);
});
console.log(`ready ${process.env["GREETING"] ?? ""}`);
let ticks = 0;
setInterval(() => console.log(`tick ${++ticks}`), 50);
