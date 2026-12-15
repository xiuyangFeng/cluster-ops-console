// 仅使用成功的 info 快照。挂载点、设备、文件系统或容量变化时不跨盘计算。
const DAY = 86400000;
const day = (at) => Math.floor(at / DAY);
const signature = (m) => JSON.stringify([m.mount, m.device, m.fs, m.size, m.inodes]);
export function recordCapacity(history, mounts, at) {
  const previous = new Map((history || []).map(h => [h.key, h.points]));
  return mounts.filter(m => !m.error && m.size > 0).map(m => {
    const key = signature(m);
    const points = (previous.get(key) || []).filter(([t]) => day(t) < day(at) && day(t) > day(at) - 90);
    points.push([at, m.used, m.iused, m.avail]);
    return { key, points };
  });
}

export function capacityView(history, mount, now, failed) {
  const points = history?.find(h => h.key === signature(mount))?.points || [];
  const latest = points.at(-1);
  const stale = failed || !latest || now - latest[0] > 2 * DAY || now < latest[0];
  const windows = [7, 30, 90].map(days => {
    const samples = points.filter(([t]) => t > now - days * DAY && t <= now);
    const first = samples[0];
    const span = first ? (latest[0] - first[0]) / DAY : 0;
    const delta = span ? latest[1] - first[1] : null;
    const files = span ? latest[2] - first[2] : null;
    const rate = span ? delta / span : null;
    const enough = !stale && samples.length >= 4 && span >= 3;
    const remaining = enough && rate > 0 ? Math.ceil(latest[3] / rate) : null;
    const inodeDays = enough && files > 0 && mount.inodes > 0 ? Math.ceil(Math.max(0, mount.inodes - latest[2]) * span / files) : null;
    return { days, count: samples.length, span, delta, files, rate, remaining, inodeDays };
  });
  const risks = [];
  if (!mount.error) {
    if (mount.size > 0 && mount.avail / mount.size <= 0.1) risks.push("可用容量 ≤ 10%");
    if (mount.inodes > 0 && mount.iused / mount.inodes >= 0.9) risks.push("inode 已用至少 90%");
    const recent = windows.find(w => w.remaining !== null || w.inodeDays !== null);
    if (recent?.remaining != null && recent.remaining <= 14) risks.push("容量可能在两周内耗尽");
    if (recent?.inodeDays != null && recent.inodeDays <= 14) risks.push("inode 可能在两周内耗尽");
  }
  return { points, windows, risks, stale, lastAt: latest?.[0] ?? null };
}

const complete = j => j?.state === "done" && !j.partial && !j.errors && !j.denied && j.endedAt > 0;
export function previousScan(scans, job) {
  if (!complete(job)) return null;
  return scans.map(s => s.job).filter(j => complete(j) && j.root === job.root && j.kind === job.kind &&
    j.threshold === job.threshold && j.endedAt < job.endedAt).sort((a,b) => b.endedAt - a.endedAt)[0] || null;
}

// 保留两次都有明确计量的项。目录阈值与属主排名截断会让缺失值具有歧义。
export function scanDelta(current, previous) {
  const { job, result } = current;
  if (!previous || !previousScan([previous], job)) return null;
  function changes(rows, oldRows, owners) {
    const old = new Map(oldRows.map(r => [r[0], r[1]]));
    return rows.flatMap(([key, bytes]) => {
      if (!old.has(key) || old.get(key) === bytes) return [];
      if (!owners && key.includes("/")) return [];
      const name = owners ? result.names?.[key] || "uid " + key : key;
      return [{ name, delta: bytes - old.get(key) }];
    }).sort((a,b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 5);
  }
  return { at: previous.job.endedAt, delta: job.bytes - previous.job.bytes,
    directories: changes(result.records, previous.result.records, false),
    owners: changes(result.owners, previous.result.owners, true) };
}
