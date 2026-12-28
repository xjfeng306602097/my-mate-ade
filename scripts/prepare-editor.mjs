// Bundle only for local delivery. Never download editor code from a client.
import { buildSync } from "esbuild";
import ts from "typescript";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const vendor = join(root, "web/vendor");
const bundle = buildSync({
  absWorkingDir:root, entryPoints:["scripts/codemirror-entry.mjs"], external:["./editor-language.js"],
  platform:"browser", target:"es2020", format:"esm", bundle:true,
  preserveSymlinks:true, write:false, metafile:true, minify:true, charset:"utf8", legalComments:"inline",
});
// The editor requests types and symbol names only. Ship the full declarations
// without the documentation examples or MDN comments, keeping license notices
// separately. Pin LF so all release jobs produce exactly the same assets.
const printer = ts.createPrinter({removeComments:true,newLine:ts.NewLineKind.LineFeed});
const standard = Object.fromEntries(["es5","es2015.core","es2015.promise","es2015.collection","es2015.iterable",
  "es2015.symbol","es2016.array.include","es2017.object","es2019.array","es2020.promise","es2021.string","dom"]
  .map(name => {
    const file = "lib." + name + ".d.ts";
    const source = ts.createSourceFile(file,readFileSync(join(root,"node_modules","typescript","lib",file),"utf8"),ts.ScriptTarget.Latest);
    return [file,printer.printFile(source).replace(/^[ \t]+/gm,"")];
  }));
const language = buildSync({
  absWorkingDir:root, entryPoints:["scripts/editor-language.mjs"], define:{process:"undefined",__ADE_LIBS__:JSON.stringify(standard)},
  platform:"browser", target:"es2020", format:"esm", bundle:true,
  preserveSymlinks:true, write:false, metafile:true, minify:true, charset:"utf8", legalComments:"inline",
});
const notices = new Map();
for (const path of [...Object.keys(bundle.metafile.inputs), ...Object.keys(language.metafile.inputs)]) {
  if (!path.startsWith("node_modules/")) continue;
  let dir = dirname(join(root, path));
  while (dir !== root && !existsSync(join(dir,"package.json"))) dir = dirname(dir);
  if (dir === root) throw Error("Missing package metadata: " + path);
  const pkg = JSON.parse(readFileSync(join(dir,"package.json"),"utf8"));
  const name = pkg.name + "@" + pkg.version;
  if (notices.has(name)) continue;
  const license = ["LICENSE","LICENSE.md","LICENSE.txt","License","License.md"].find(file => existsSync(join(dir,file)));
  if (!license) throw Error("Missing editor license: " + name);
  notices.set(name,readFileSync(join(dir,license),"utf8").replace(/\r\n/g,"\n").trim());
}
if (![...notices.keys()].some(name => name.startsWith("codemirror@"))) throw Error("Missing CodeMirror attribution");
mkdirSync(vendor,{recursive:true});
writeFileSync(join(vendor,"editor.js"),bundle.outputFiles[0].contents);
writeFileSync(join(vendor,"editor-language.js"),language.outputFiles[0].contents);
notices.set("TypeScript additional notices",readFileSync(join(root,"node_modules/typescript/ThirdPartyNoticeText.txt"),"utf8").replace(/\r\n/g,"\n").trim());
writeFileSync(join(vendor,"editor.LICENSE.txt"), [...notices.keys()].sort()
  .map(name => name + "\n\n" + notices.get(name) + "\n").join("\n"));
