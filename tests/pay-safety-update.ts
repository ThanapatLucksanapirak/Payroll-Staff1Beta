// Saves the results that tests/pay-safety.test.ts compares with. Run it only after a
// change to pay that was meant to happen, then read the difference before committing:
//
//   node --import tsx tests/pay-safety-update.ts zero-weekly-limit
//   node --import tsx tests/pay-safety-update.ts locked
import fs from "node:fs";
import { computeTimesheet } from "../shared/payExtras";
import { casesToFinalize, lockedCases, openLater, save, toLine, zeroWeeklyLimitCases } from "./pay-safety-cases";

const at = (name: string) => new URL(`./fixtures/pay-safety/${name}`, import.meta.url);
const write = (name: string, about: string, lines: string[]) => {
  fs.writeFileSync(at(name), `# ${about}\n# Invented data. Columns: case, hash of the whole result, totals (days are full/half/flagged), then each person's pay.\n${lines.join("\n")}\n`);
  console.log(`${name}: ${lines.length} cases saved`);
};

const which = process.argv[2];
if (which === "zero-weekly-limit") {
  write("zero-weekly-limit.txt", "Overtime on with a weekly limit of 0. Kept apart because its meaning is being changed on purpose.", zeroWeeklyLimitCases().map(toLine));
} else if (which === "locked") {
  // What was paid is never worked out again: finals.json is written once and then kept.
  if (!fs.existsSync(at("finals.json"))) {
    const rows = casesToFinalize().map((c) => save(c, "final", computeTimesheet(c.doc, c.categories)));
    fs.writeFileSync(at("finals.json"), `[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]\n`);
    console.log(`finals.json: ${rows.length} finalized timesheets saved`);
  }
  const finals = JSON.parse(fs.readFileSync(at("finals.json"), "utf8"));
  write("locked.txt", "Pay that must not change, first saved from the live version 77ed7a4.", [...lockedCases(), ...finals.map(openLater)].map(toLine));
} else {
  console.error("Say which results to save: zero-weekly-limit or locked");
  process.exitCode = 1;
}
