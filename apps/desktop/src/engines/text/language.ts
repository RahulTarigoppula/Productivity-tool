/** Choose a language for any text file: by file name, then by shebang line. */
import { LanguageDescription, type LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";

const SHEBANG: Record<string, string> = {
  python: "Python", python3: "Python", node: "JavaScript", deno: "TypeScript", bash: "Shell", sh: "Shell", zsh: "Shell",
  ruby: "Ruby", perl: "Perl", php: "PHP", lua: "Lua", pwsh: "PowerShell", Rscript: "R",
};

const EXTRA_NAMES: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  ".gitignore": "Properties files", ".env": "Properties files", ".editorconfig": "Properties files", ".gitattributes": "Properties files",
  ".gitconfig": "Properties files", ".npmrc": "Properties files", ".bashrc": "Shell", ".zshrc": "Shell", ".profile": "Shell", ".bash_profile": "Shell",
  Dockerfile: "Dockerfile", Containerfile: "Dockerfile", Makefile: "Shell", makefile: "Shell", GNUmakefile: "Shell", Jenkinsfile: "Groovy",
  Vagrantfile: "Ruby", Gemfile: "Ruby", Rakefile: "Ruby", Podfile: "Ruby", Brewfile: "Ruby", Procfile: "Shell", "CMakeLists.txt": "CMake",
});

/** Languages without a highlighter of their own, coloured by the closest one (comments, strings
 *  and keywords mostly line up). Every other extension still opens as plain, editable text. */
const BY_EXTENSION: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  ex: "Ruby", exs: "Ruby", eex: "HTML", heex: "HTML", leex: "HTML",
  zig: "Rust", nim: "Python", nims: "Python", mojo: "Python", gd: "Python", pyi: "Python", pyw: "Python",
  sol: "JavaScript", gql: "JavaScript", graphql: "JavaScript", prisma: "JavaScript", hx: "Haxe",
  tf: "TOML", tfvars: "TOML", hcl: "TOML", nix: "JavaScript", bicep: "JavaScript",
  svelte: "HTML", astro: "HTML", razor: "HTML", cshtml: "HTML", vbhtml: "HTML", hbs: "HTML", handlebars: "HTML", mustache: "HTML",
  twig: "HTML", ejs: "HTML", erb: "HTML", njk: "HTML", jsp: "HTML", aspx: "HTML", htm: "HTML", xhtml: "HTML",
  csproj: "XML", vbproj: "XML", fsproj: "XML", vcxproj: "XML", props: "XML", targets: "XML", xaml: "XML", axaml: "XML", plist: "XML",
  resx: "XML", config: "XML", xsd: "XML", xsl: "XML", xslt: "XML", wsdl: "XML", svg: "XML", kml: "XML", gpx: "XML", manifest: "XML", nuspec: "XML",
  ini: "Properties files", cfg: "Properties files", conf: "Properties files", reg: "Properties files", inf: "Properties files", env: "Properties files",
  bat: "Shell", cmd: "Shell", ahk: "Shell", fish: "Shell", ksh: "Shell", csh: "Shell", awk: "Shell",
  gradle: "Groovy", kts: "Kotlin", mjs: "JavaScript", cjs: "JavaScript", mts: "TypeScript", cts: "TypeScript",
  asm: "Gas", s: "Gas", nasm: "Gas", inc: "PHP", ino: "C++", pde: "Java", cu: "C++", cuh: "C++", hlsl: "C++", glsl: "C", vert: "C", frag: "C", shader: "C++",
  m: "Objective-C", mm: "Objective-C++", vb: "VB.NET", bas: "VB.NET", vba: "VB.NET", cls: "VB.NET", pas: "Pascal", dpr: "Pascal",
  adb: "Pascal", ads: "Pascal", f90: "Fortran", f95: "Fortran", for: "Fortran", rkt: "Scheme", ss: "Scheme", lsp: "Common Lisp", el: "Common Lisp",
  cljc: "Clojure", fsx: "F#", fsi: "F#", mli: "OCaml", re: "OCaml", res: "OCaml", purs: "Haskell", elm: "Elm", gleam: "Rust", v: "Verilog",
  sv: "SystemVerilog", vhd: "VHDL", tex: "LaTeX", bib: "LaTeX", rst: "Markdown", adoc: "Markdown", org: "Markdown",
  lock: "TOML", jsonc: "JSON", json5: "JSON", geojson: "JSON", har: "JSON", ipynb: "JSON", webmanifest: "JSON", babelrc: "JSON", eslintrc: "JSON",
  yml: "YAML", sql: "SQL", psql: "PostgreSQL", hql: "SQL", ps1: "PowerShell", psm1: "PowerShell", psd1: "PowerShell",
});

export function detectLanguage(name: string, firstLine: string): LanguageDescription | null {
  const base = name.split(/[\\/]/).pop() ?? name;
  if (EXTRA_NAMES[base]) return LanguageDescription.matchLanguageName(languages, EXTRA_NAMES[base], true);
  const byName = LanguageDescription.matchFilename(languages, base);
  if (byName) return byName;
  const ext = /\.([^.]+)$/.exec(base)?.[1].toLowerCase();
  if (ext && BY_EXTENSION[ext]) return LanguageDescription.matchLanguageName(languages, BY_EXTENSION[ext], true);
  const m = /^#!\s*(?:\/usr\/bin\/env\s+)?\S*?([A-Za-z0-9]+)(?:\s|$)/.exec(firstLine);
  if (m && SHEBANG[m[1]]) return LanguageDescription.matchLanguageName(languages, SHEBANG[m[1]], true);
  if (/^\s*<\?xml/.test(firstLine)) return LanguageDescription.matchLanguageName(languages, "XML", true);
  if (/^\s*[[{]/.test(firstLine) && /\.json\w*$/i.test(base)) return LanguageDescription.matchLanguageName(languages, "JSON", true);
  // Files without a telling name: recognised by how they start.
  if (/^\s*<\?php/.test(firstLine)) return LanguageDescription.matchLanguageName(languages, "PHP", true);
  if (/^\s*<(!doctype html|html)\b/i.test(firstLine)) return LanguageDescription.matchLanguageName(languages, "HTML", true);
  if (!/\.[^.]+$/.test(base) && /^\s*[[{]\s*("|$)/.test(firstLine)) return LanguageDescription.matchLanguageName(languages, "JSON", true);
  if (/^---\s*$/.test(firstLine) && /\.(ya?ml|txt)$|^[^.]+$/i.test(base)) return LanguageDescription.matchLanguageName(languages, "YAML", true);
  return null;
}

export async function loadLanguage(desc: LanguageDescription | null): Promise<LanguageSupport | null> {
  if (!desc) return null;
  try {
    return await desc.load();
  } catch {
    return null;
  }
}

export const ALL_LANGUAGES = languages;

/** Indentation used by the file: tabs, or the most common space step. */
export function detectIndent(text: string, fallback: number): { unit: string; size: number } {
  let tabs = 0, spaces = 0;
  const steps = new Map<number, number>();
  let prev = 0;
  const lines = text.split("\n", 2000);
  for (const l of lines) {
    if (!l.trim()) continue;
    if (l[0] === "\t") tabs++;
    else if (l[0] === " ") {
      spaces++;
      const n = l.length - l.trimStart().length;
      const d = Math.abs(n - prev);
      if (d > 0 && d <= 8) steps.set(d, (steps.get(d) ?? 0) + 1);
      prev = n;
      continue;
    }
    prev = 0;
  }
  if (tabs > spaces) return { unit: "\t", size: fallback };
  if (!spaces) return { unit: " ".repeat(fallback), size: fallback };
  const best = [...steps.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
  return { unit: " ".repeat(best), size: best };
}
