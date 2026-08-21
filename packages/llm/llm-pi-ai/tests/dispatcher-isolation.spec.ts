/**
 * Fresh-process regression for provider-scoped transport hardening.
 *
 * The global-dispatcher invariants are verified in a brand-new Node child
 * process (see `fixtures/dispatcher-probe.ts`), not in the Vitest worker: the
 * worker's import graph is the test harness's own, so an assertion there could
 * be masked by whatever the harness already loaded. The child starts with a
 * truly empty import graph, reports the dispatcher values and descriptors
 * around a real hardened initialization, and exits with a real status; this
 * suite asserts on the child's exit code, stdout, and stderr.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const probe = fileURLToPath(new URL('./fixtures/dispatcher-probe.ts', import.meta.url))
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

interface DescriptorReport {
  configurable: boolean
  enumerable: boolean
  writable: boolean
  hasValue: boolean
  hasGet: boolean
  hasSet: boolean
}

interface SlotReport {
  present: boolean
  kind: string
  descriptor: DescriptorReport | null
}

interface ProbeReport {
  mode: string
  nodeVersion: string
  startup?: SlotReport[]
  beforeHardened?: SlotReport[]
  afterHardened?: SlotReport[]
  sameValues?: boolean
  sameDescriptors?: boolean
  slotsStillAbsent?: boolean
  startupToBootstrapChangedOnlyByNode?: boolean
  bootstrapFetch?: string
  hardenedFetch?: string
  nodeDefaultFetch?: string
  undiciDefaultFetch?: string
  firstFetchOutcome?: string
  firstFetchCause?: string
  slotsChangedByUndici?: boolean
  legacyManagerStillWorks?: boolean
}

async function runProbe(mode: string): Promise<{ report: ProbeReport; stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx/esm', probe, mode],
    { encoding: 'utf8', timeout: 60_000, windowsHide: true, cwd: repoRoot },
  )
  const reportLine = stdout
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('DSH_PROBE_REPORT '))
    .pop()
  if (reportLine === undefined) {
    throw new Error(`probe produced no report; stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`)
  }
  return { report: JSON.parse(reportLine.slice('DSH_PROBE_REPORT '.length)) as ProbeReport, stdout, stderr }
}

describe('fresh-process global dispatcher isolation', () => {
  it('leaves undici.globalDispatcher values and descriptors untouched by hardened initialization', async () => {
    const { report, stderr } = await runProbe('hardened')

    // The child process must have exited cleanly (execFile rejects otherwise);
    // assert the report and stderr are also clean.
    expect(stderr).not.toContain('DSH_PROBE_FAILURE')
    expect(report.nodeVersion).toBe(process.version)

    // True startup state: the probe must not have imported external Undici
    // before recording it (the entire point of a fresh-process regression).
    expect(report.startup?.every(slot => !slot.present)).toBe(true)

    // Node's own bootstrap fetch initializes the slots exactly once, with
    // non-configurable, writable value properties.
    expect(report.bootstrapFetch).toBe('dsh-undici-bootstrap')
    expect(report.startupToBootstrapChangedOnlyByNode).toBe(true)
    expect(report.beforeHardened?.every(slot => slot.present && slot.kind === 'object')).toBe(true)
    for (const slot of report.beforeHardened ?? []) {
      expect(slot.descriptor).toMatchObject({
        configurable: false,
        enumerable: false,
        writable: true,
        hasValue: true,
        hasGet: false,
        hasSet: false,
      })
    }

    // Hardened initialization — external Undici import, provider Agent
    // creation, and a real pooled fetch — changes neither values nor
    // descriptors. The slots are non-configurable, so "write the old value
    // back" could never be a fix; the only correct behavior is to not touch
    // them at all, which is what this asserts.
    expect(report.sameValues).toBe(true)
    expect(report.sameDescriptors).toBe(true)
    expect(report.afterHardened).toEqual(report.beforeHardened)

    // Every fetch surface keeps working after initialization.
    expect(report.hardenedFetch).toBe('hardened-ok')
    expect(report.nodeDefaultFetch).toBe('node-default-ok')
    expect(report.undiciDefaultFetch).toBe('undici-default-ok')
  })

  it('never loads external Undici for a non-hardened provider path', async () => {
    const { report, stderr } = await runProbe('legacy')

    expect(stderr).not.toContain('DSH_PROBE_FAILURE')
    expect(report.sameValues).toBe(true)
    expect(report.sameDescriptors).toBe(true)
    // External Undici's import would create the dispatcher slots; their
    // continued absence proves the legacy path never loaded it.
    expect(report.slotsStillAbsent).toBe(true)
  })

  it('fails closed when external Undici would change the process dispatcher state', async () => {
    const { report, stderr } = await runProbe('polluted')

    expect(stderr).not.toContain('DSH_PROBE_FAILURE')
    // The hardened fetch must fail rather than silently accept a changed
    // global dispatcher, and the retained cause must name the pollution
    // check. The slots non-configurable, so "write the old value back" is
    // impossible; fail-closed is the only safe behavior.
    expect(report.firstFetchOutcome).toContain('network transport failure')
    expect(report.firstFetchCause).toBe('external Undici changed the process dispatcher state')
    expect(report.slotsChangedByUndici).toBe(true)
    // Non-hardened bookkeeping in the same process stays usable.
    expect(report.legacyManagerStillWorks).toBe(true)
  })
})
