// Self-contained Android instrumentation. Never install into, instrument or read the real client.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";

const root=fileURLToPath(new URL("../../",import.meta.url)), win=process.platform==="win32";
const src=join(root,"android/src/main/java/com/mymate/ade");
const sdk=process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  join(homedir(),win?"AppData/Local/Android/Sdk":process.platform==="darwin"?"Library/Android/sdk":"Android/Sdk");
const tools=join(sdk,"build-tools/35.0.0"), platform=join(sdk,"platforms/android-35/android.jar");
const store=join(homedir(),".android/debug.keystore");
if (!existsSync(store)) throw Error("Build the debug Android app first to create your local debug key.");
const cache=join(root,".cache/android");
mkdirSync(cache,{recursive:true});
const cwd=mkdtempSync(join(cache,"test-"));
function run(name,...args) {
  const cmd=name+(win?".exe":"");
  const path=["zipalign","aapt2"].includes(name)?join(tools,cmd):
    process.env.JAVA_HOME?join(process.env.JAVA_HOME,"bin",cmd):cmd;
  return execFileSync(path,args,{cwd,windowsHide:true,encoding:"utf8",stdio:["ignore","pipe","inherit"]});
}
const id="com.mymate.ade.p0probe";
writeFileSync(join(cwd,"AndroidManifest.xml"),'<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="'+id+'">'+
  '<application android:allowBackup="false" android:label="ADE offline test" />'+
  '<instrumentation android:name="com.mymate.ade.OfflineProbe" android:targetPackage="'+id+'"/></manifest>');
run("aapt2","link","-I",platform,"--manifest","AndroidManifest.xml","--min-sdk-version","26",
  "--target-sdk-version","35","--version-code","1","--version-name","test","-o","base.apk");
for(const dir of ["classes","dex"]) mkdirSync(join(cwd,dir));
run("javac","-encoding","UTF-8","-source","8","-target","8","-bootclasspath",
  [join(tools,"core-lambda-stubs.jar"),platform].join(delimiter),"-d","classes",
  ...["Address","DevicePreferences","Vault","AlertReceipts","NetworkTransition","ReviewAlerts"].map(f=>join(src,f+".java")),
  join(root,"android/test/NotificationProbe.java"), join(root,"android/test/OfflineProbe.java"));
run("jar","cf","test.jar","-C","classes",".");
run("java","-cp",join(tools,"lib/d8.jar"),"com.android.tools.r8.D8","--lib",platform,
  "--min-api","26","--output","dex","test.jar");
run("jar","uf","base.apk","-C","dex","classes.dex");
run("zipalign","-f","4","base.apk","aligned.apk");
const signer=join(tools,"lib/apksigner.jar");
run("java","-jar",signer,"sign","--ks",store,"--ks-key-alias","androiddebugkey",
  "--ks-pass","pass:android","--key-pass","pass:android","--out","probe.apk","aligned.apk");
run("java","-jar",signer,"verify","probe.apk");
const meta=run("aapt2","dump","badging","probe.apk");
if (!meta.startsWith("package: name='"+id+"'") || /uses-permission|launchable-activity/.test(meta))
  throw Error("Unexpected test application or permissions");
copyFileSync(join(cwd,"probe.apk"),join(cache,"OfflineProbe.apk"));
console.log("Built test-only .cache/android/OfflineProbe.apk for "+id+".");
