/**
 * Fresh-process regression: transport preparation is not charged to the
 * first-token wait.
 *
 * A cold process spends ~85ms loading the external Undici runtime and creating
 * the provider Agent. With a 20ms first-token deadline, any implementation
 * that arms the deadline before that preparation would abort the request
 * before the SDK ever dispatched — the provider would never receive a POST,
 * and a test that unconditionally waited for the server to observe the close
 * would hang forever. This suite runs the real adapter path in a brand-new
 * child (see `fixtures/first-token-cold-start-probe.ts`) against a provider
 * that accepts the POST and never sends response headers, and asserts the
 * POST really was dispatched, the deadline fired, and the server observed the
 * connection close.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const probe = fileURLToPath(new URL('./fixtures/first-token-cold-start-probe.ts', import.meta.url))
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

interface ProbeReport {
  mode: string
  outcome: string
  failureCode?: string
  failureMessage?: string
  requestArrived: boolean
  paths: number
  closedResponses: number
  elapsedMs: number
}

describe('first-token timeout with cold transport', () => {
  it('does not charge transport preparation to a 20ms first-token deadline', async () => {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', 'tsx/esm', probe],
      { encoding: 'utf8', timeout: 60_000, windowsHide: true, cwd: repoRoot },
    )
    expect(stderr).not.toContain('DSH_PROBE_FAILURE')
    const reportLine = stdout
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('DSH_PROBE_REPORT '))
      .pop()
    if (reportLine === undefined) {
      throw new Error(`cold-start probe produced no report; stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`)
    }
    const report = JSON.parse(reportLine.slice('DSH_PROBE_REPORT '.length)) as ProbeReport

    // The deadline fired and was classified as a first-token timeout, not a
    // connect timeout and not an abort.
    expect(report.outcome).toBe('threw')
    expect(report.failureCode).toBe('TIMEOUT')
    expect(report.failureMessage).toContain('first token timeout after 20ms')

    // The provider received exactly one POST: the transport was prepared
    // before the deadline started, so the request dispatched inside the 20ms
    // window instead of being aborted pre-dispatch by the cold load.
    expect(report.requestArrived).toBe(true)
    expect(report.paths).toBe(1)

    // The timeout aborted the in-flight request: the server observed the
    // held response's connection close. The probe exited well inside the
    // suite's 60s bound.
    expect(report.closedResponses).toBe(1)
    expect(report.elapsedMs).toBeLessThan(5_000)
  })
})
