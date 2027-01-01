// pin-watch.json の確かめを 1 つずつ流し、外せるようになったものを JSON で出す (issue を立てるのは pin-watch.yml)。
// `bun pin-watch.ts`。依存は無い (版の範囲の判定は Bun.semver を使い、自前で書かない)。
// 確かめに失敗したものは「外せない」ではなく error として出す
type Json = Record<string, any>;
type Result = { ok: boolean; detail: string };

const { watches }: { watches: Json[] } = await Bun.file(new URL("./pin-watch.json", import.meta.url)).json();

// 相手が応答しないときに job を止めない
const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(30_000) });

const json = async (url: string): Promise<any> => {
  const res = await get(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
};

// semver として読める版だけを比べる (読めない版を Bun.semver.order に渡すと、等しいとみなされうる)
const SEMVER = /^\d+\.\d+\.\d+(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const isVersion = (v: string) => SEMVER.test(v);
// プレリリースは「-」から「+」(ビルドの付記) の手前まで。付記の中の「-」はプレリリースではない
const isPrerelease = (v: string) => SEMVER.exec(v)?.[1] !== undefined;
const newestFirst = (a: string, b: string) => Bun.semver.order(b, a);

const checks: Record<string, (c: Json) => Promise<Result>> = {
  // 最新の版の peerDependencies が、その版を受け付けるか。version が "latest" なら peer の今の latest で確かめる
  // (相手が x.0.0 を飛ばして ^x.1.0 から受け付けると、x.0.0 で確かめていては外せることに気づけない)
  async "npm-peer"({ package: name, peer, version }) {
    const latest = await json(`https://registry.npmjs.org/${name}/latest`);
    const range: string | undefined = latest.peerDependencies?.[peer];
    if (!range) return { ok: false, detail: `${name}@${latest.version} に peerDependencies.${peer} が無い` };
    const want = version === "latest" ? (await json(`https://registry.npmjs.org/${peer}/latest`)).version : version;
    return { ok: Bun.semver.satisfies(want, range), detail: `${name}@${latest.version} の ${peer} は ${range} (${want} で確かめた)` };
  },
  // 最新の版の依存 (optional・peer を含む) が、その版を受け付けるか (overrides で上げた間接依存)。依存しなくなったら外せる
  async "npm-dep"({ package: name, dep, version }) {
    if (!isVersion(version)) throw new Error(`pin-watch.json の版 ${version} が semver ではない`);
    const latest = await json(`https://registry.npmjs.org/${name}/latest`);
    const range: string | undefined =
      latest.dependencies?.[dep] ?? latest.optionalDependencies?.[dep] ?? latest.peerDependencies?.[dep];
    if (!range) return { ok: true, detail: `${name}@${latest.version} は ${dep} に依存していない` };
    // ぴったりの版で固定している相手 (miniflare の ws など) は、その版より上に飛んでも外せる
    const ok = isVersion(range) ? Bun.semver.order(range, version) >= 0 : Bun.semver.satisfies(version, range);
    return { ok, detail: `${name}@${latest.version} の ${dep} は ${range}` };
  },
  // その版以上の正式版 (プレリリースでない) が出ているか
  async "npm-stable"({ package: name, version }) {
    if (!isVersion(version)) throw new Error(`pin-watch.json の版 ${version} が semver ではない`);
    const doc = await json(`https://registry.npmjs.org/${name}`);
    const stable = Object.keys(doc.versions)
      .filter((v) => isVersion(v) && !isPrerelease(v) && Bun.semver.order(v, version) >= 0)
      .sort(newestFirst);
    return {
      ok: stable.length > 0,
      detail: stable.length ? `正式版 ${stable[0]}` : `${version} 以上の正式版は無い (latest: ${doc["dist-tags"].latest})`,
    };
  },
  // NuGet の最新の正式版の依存が、その版以上を引くか (直接参照で上げた間接依存)。依存しなくなったら外せる。
  // 依存の版は下限 (`10.0.2` か `[10.0.2, )`) で、対象のフレームワークのどれか 1 つでも下回れば外せない
  async "nuget-dep"({ package: name, dep, version }) {
    const id = name.toLowerCase();
    const base = `https://api.nuget.org/v3-flatcontainer/${id}`;
    const { versions }: { versions: string[] } = await json(`${base}/index.json`);
    const latest = versions.filter((v) => isVersion(v) && !isPrerelease(v)).sort(newestFirst)[0];
    if (!latest) throw new Error(`${name} に正式版が無い`);
    const res = await get(`${base}/${latest}/${id}.nuspec`);
    if (!res.ok) throw new Error(`${name} ${latest} の nuspec: ${res.status}`);
    const mins = [...(await res.text()).matchAll(/<dependency\s+id="([^"]+)"\s+version="\[?\s*([^,\])"]+)/gi)]
      .filter((m) => m[1].toLowerCase() === dep.toLowerCase())
      // NuGet の版は 2〜4 桁で書ける (`10.0`・`10.0.2.0`)。3 桁にそろえて、読めないもの (排他の `(` など) は error
      .map((m) => {
        const parts = m[2].trim().split(".");
        const v = [...parts, "0", "0"].slice(0, Math.max(3, parts.length)).join(".").replace(/^(\d+\.\d+\.\d+)\.0$/, "$1");
        if (!isVersion(v)) throw new Error(`${name} ${latest} の ${dep} の版 ${m[2]} が読めない`);
        return v;
      });
    if (mins.length === 0) return { ok: true, detail: `${name} ${latest} は ${dep} に依存していない` };
    const low = mins.sort((a, b) => Bun.semver.order(a, b))[0];
    return { ok: Bun.semver.order(low, version) >= 0, detail: `${name} ${latest} の ${dep} は ${low} 以上` };
  },
  // GitHub の issue が直して閉じられたか (相手の不具合待ち)。直さずに閉じられたら人が見直すので error
  async "github-issue-closed"({ repo, issue }) {
    const token = process.env.GH_TOKEN;
    const res = await fetch(`https://api.github.com/repos/${repo}/issues/${issue}`, {
      headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`${repo}#${issue}: ${res.status}`);
    const { state, state_reason } = await res.json();
    // state_reason は古い issue だと null のことがある。null は直したものと同じに扱う
    if (state === "closed" && state_reason && state_reason !== "completed")
      throw new Error(`${repo}#${issue} は直さずに閉じられた (${state_reason})。固定の理由を見直す`);
    return { ok: state === "closed", detail: `${repo}#${issue} は ${state}${state_reason ? ` (${state_reason})` : ""}` };
  },
  // .NET のチャネルが正式リリース (active) になったか
  async "dotnet-ga"({ channel }) {
    const index = await json("https://dotnetcli.blob.core.windows.net/dotnet/release-metadata/releases-index.json");
    const c = index["releases-index"].find((r: Json) => r["channel-version"] === channel);
    if (!c) return { ok: false, detail: `${channel} はまだ一覧に無い` };
    return { ok: c["support-phase"] === "active", detail: `${channel}: ${c["support-phase"]} (${c["latest-release"]})` };
  },
  // ページから文言が消えたか (動作環境の表など)
  // marker はその表が読めている目印で、無ければ作りが変わったとみて error にする (作り替えを対応と取り違えない)
  async "page-text-gone"({ url, text, marker }) {
    const body = await pageText(url, marker);
    return { ok: !body.includes(text), detail: body.includes(text) ? `まだ「${text}」` : `「${text}」が無くなった` };
  },
};

// ページを字だけにする (タグを外し、空白を 1 つにまとめる)。marker が無ければ作りが変わったとみて error
async function pageText(url: string, marker: string): Promise<string> {
  const res = await get(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const body = (await res.text()).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  if (!body.includes(marker)) throw new Error(`${url} に目印「${marker}」が無い (ページの作りが変わった)`);
  return body;
}

const results: Json[] = [];
for (const w of watches) {
  try {
    const check = checks[w.check.type];
    if (!check) throw new Error(`確かめ方 ${w.check.type} は無い`);
    results.push({ ...w, ...(await check(w.check)) });
  } catch (e) {
    results.push({ ...w, ok: false, error: String((e as Error).message ?? e) });
  }
}
for (const r of results) console.error(`${r.ok ? "外せる" : r.error ? "失敗" : "まだ"}\t${r.id}\t${r.error ?? r.detail}`);
console.log(JSON.stringify(results));
