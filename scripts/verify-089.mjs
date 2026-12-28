// Run after npm run build. Uses temporary workspaces and local, scripted
// providers. Never starts a live model or touches a paired device.
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";

const cwd=fileURLToPath(new URL("../",import.meta.url));
function run(label, files) {
  const result=spawnSync(process.execPath, [
    "--experimental-sqlite","--no-warnings","--test","--test-reporter=tap",
    ...files.map(name=>"test/"+name+".test.mjs"),
  ],{cwd,windowsHide:true,encoding:"utf8",timeout:150000});
  const passed=Number(result.stdout?.match(/^# pass (\d+)/m)?.[1]);
  const skipped=Number(result.stdout?.match(/^# skipped (\d+)/m)?.[1]);
  if(result.error || result.status!==0 || !(passed>0) || skipped!==0) {
    console.error(result.stdout,result.stderr);
    throw result.error ?? new Error(label+" failed or skipped a case");
  }
  console.log(label+" passed "+passed);
  return passed;
}

let total=0;
for(let i=1;i<=10;i++) {
  total+=run("Capture, timeline, external edits and paired phone "+i+"/10",[
    "snapshot-integrity-089","rewind-external-edits-089","mobile-rewind-089",
  ]);
}
total+=run("Handoff, persisted review attempts and alert delivery",[
  "handoff-retry-089","team-dag-session","team-alerts","mobile-continuity",
]);
console.log("Total assertions by test case (including repetitions): "+total);
