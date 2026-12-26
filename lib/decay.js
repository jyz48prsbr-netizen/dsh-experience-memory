export const DEFAULTS = {
  decayEnabled: true,
  decayHalfLifeDays: 7,
  decayMinAgeDays: 3,
  decayGraceDays: 3,
  decayArchiveThreshold: 0.2,
  decayRejuvenationSaveHours: 6,
  decaySweepIntervalHours: 24,
}

const PROTECTED_KINDS = new Set(['convention', 'decision', 'principle'])

export function importanceOf(entry) {
  if (entry.importanceOverride !== undefined && entry.importanceOverride !== null) {
    const n = Number(entry.importanceOverride)
    if (Number.isFinite(n)) return Math.max(0, Math.min(1, n))
  }
  if (entry.confidence === 'disputed') return 0
  if (entry.confidence === 'tentative') return 0.1
  if (entry.confidence === 'verified' || PROTECTED_KINDS.has(entry.kind)) return 0.95
  if (entry.kind === 'lesson') return 0.5
  return 0.15
}

export function ageDaysOf(entry, now) {
  const last = entry.lastAccessedAt ?? entry.updatedAt ?? entry.createdAt ?? now
  return Math.max(0, (now - last) / 86400000)
}

export function retentionOf(entry, now = Date.now(), config = {}) {
  const halfLife = config.decayHalfLifeDays ?? DEFAULTS.decayHalfLifeDays
  const effective = ageDaysOf(entry, now) * (1 - importanceOf(entry))
  return Math.exp(-Math.pow(effective / halfLife, 0.8))
}

export function shouldArchive(entry, now = Date.now(), config = {}) {
  if (entry.status !== 'active') return false
  if (config.decayEnabled === false) return false
  if (entry.confidence === 'verified') return false
  if (config.ownerConfirmedIds?.includes(entry.id)) return false
  const minAge = config.decayMinAgeDays ?? DEFAULTS.decayMinAgeDays
  const grace = config.decayGraceDays ?? DEFAULTS.decayGraceDays
  const threshold = config.decayArchiveThreshold ?? DEFAULTS.decayArchiveThreshold
  const ageDays = ageDaysOf(entry, now)
  if (ageDays < minAge || ageDays < grace) return false
  return retentionOf(entry, now, config) < threshold
}
