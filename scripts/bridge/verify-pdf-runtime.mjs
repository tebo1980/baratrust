#!/usr/bin/env node
/**
 * BaraTrust Bridge — PDF Runtime & Error-Handling Verification Script (Phase 3E.1)
 *
 * Profiles actual headless Chromium PDF rendering (duration, memory, page count, font
 * rendering, pagination) AND verifies fail-closed error handling (Chromium unavailable,
 * mid-render crash, retry recovery, and zero silent degradation).
 *
 * Run via: npx tsx scripts/bridge/verify-pdf-runtime.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import { seedPhase3dAcceptanceScenarios } from '../../src/lib/bridge/phase3d-seed';
import { loadStoredCampaignReport } from '../../src/lib/bridge/operator-service';
import {
  BridgePdfRenderError,
  generateMerchantReportPdfBuffer,
} from '../../src/lib/bridge/report-pdf';

function createPgliteAdapter(db) {
  return {
    async executeInTransaction(fn) {
      return db.transaction(async (pgTx) => {
        const runner = {
          query: async (sql, params) => {
            const res = await pgTx.query(sql, params);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        };
        return fn(runner);
      });
    },
  };
}

function countPdfPages(buf) {
  const text = buf.toString('latin1');
  const matches = text.match(/\/Type\s*\/Page\b/g);
  return matches ? matches.length : 0;
}

async function main() {
  const db = new PGlite();
  try {
    const root = process.cwd();
    await db.exec(fs.readFileSync(path.join(root, 'drizzle/0004_bridge_production_foundation.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(root, 'drizzle/0005_bridge_phase3c_issuance_redemption.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(root, 'drizzle/0006_bridge_phase3d_operations_bi.sql'), 'utf8'));

    const adapter = createPgliteAdapter(db);
    const seeded = await seedPhase3dAcceptanceScenarios(adapter);
    const reportId = seeded.approvedSampleReportIds[0];
    const report = await loadStoredCampaignReport(adapter, reportId, null);
    if (!report) throw new Error('Seeded approved report not found');

    const snapshotBefore = JSON.stringify(report.frozenSnapshot);
    const rssBeforeMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;

    // 1. Cold render profile
    const t0 = performance.now();
    const res1 = await generateMerchantReportPdfBuffer(report);
    const coldMs = Math.round(performance.now() - t0);
    const rssAfterColdMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;

    // 2. Warm render profile
    const t1 = performance.now();
    const res2 = await generateMerchantReportPdfBuffer(report);
    const warmMs = Math.round(performance.now() - t1);
    const rssAfterWarmMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;

    // 3. Chromium unavailable failure (MUST throw BridgePdfRenderError, NEVER silent fallback)
    let unavailableCode = null;
    try {
      await generateMerchantReportPdfBuffer(report, { executablePathOverride: null });
    } catch (err) {
      if (err instanceof BridgePdfRenderError) {
        unavailableCode = err.code;
      }
    }

    // 4. Intentional mid-render failure
    let renderFailCode = null;
    try {
      await generateMerchantReportPdfBuffer(report, { simulateRenderFailure: 'Simulated OOM / crash' });
    } catch (err) {
      if (err instanceof BridgePdfRenderError) {
        renderFailCode = err.code;
      }
    }

    // 5. Retry after failure succeeds cleanly and snapshot remains byte-for-byte intact
    const tRetry = performance.now();
    const retryRes = await generateMerchantReportPdfBuffer(report);
    const retryMs = Math.round(performance.now() - tRetry);
    const reportAfter = await loadStoredCampaignReport(adapter, reportId, null);
    const snapshotIntact = JSON.stringify(reportAfter?.frozenSnapshot) === snapshotBefore;

    const metrics = {
      status: 'PASS',
      renderer: res1.renderer,
      coldRenderMs: coldMs,
      warmRenderMs: warmMs,
      retryRenderMs: retryMs,
      rssBeforeMb,
      rssAfterColdMb,
      rssAfterWarmMb,
      pdfBytes: res1.pdfBuffer.byteLength,
      pageCount: countPdfPages(res1.pdfBuffer),
      warmBytes: res2.pdfBuffer.byteLength,
      retryBytes: retryRes.pdfBuffer.byteLength,
      unavailableErrorCode: unavailableCode,
      simulatedCrashErrorCode: renderFailCode,
      noSilentFallback: unavailableCode === 'CHROMIUM_UNAVAILABLE' && renderFailCode === 'PDF_RENDER_FAILED',
      snapshotPreservedAfterFailures: snapshotIntact,
      vercelDeploymentRequirements: {
        runtime: 'nodejs',
        maxDurationSeconds: 60,
        recommendedMemoryMb: 1600,
        serverlessPackage: '@sparticuz/chromium',
        deployedVercelRuntimeVerified: false,
        note: 'Local Chromium execution verified; deployed Vercel Serverless invocation must be confirmed once staging deployment is authorized.',
      },
    };

    console.log(JSON.stringify(metrics, null, 2));
    if (!metrics.noSilentFallback || !metrics.snapshotPreservedAfterFailures || metrics.pageCount < 2) {
      process.exitCode = 1;
    }
  } finally {
    await db.close();
  }
}

main().then(() => process.exit(process.exitCode || 0));
