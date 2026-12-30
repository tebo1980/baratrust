'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import BridgeAuthActionButton from '@/components/bridge/BridgeAuthActionButton';
import {
  buildBreakEvenCeilingExplanation,
  formatMoneyCents,
} from '@/lib/bridge/financials';
import { formatLoyaltyModeLabel } from '@/lib/bridge/intelligence';
import {
  formatPluralCount,
  resolveBridgeRuntimeEnvironment,
  type BridgeRuntimeEnvironmentDescriptor,
} from '@/lib/bridge/runtime-environment';
import type { MerchantDashboardAnalyticsPayload } from '@/lib/bridge/analytics-ledger';

interface Props {
  initialMerchantId: string;
  initialCampaignId: string;
  viewer: {
    displayName: string;
    email: string;
    effectiveRole: string;
    isBaratrustAdmin: boolean;
  };
  merchantOptions: Array<{ id: string; name: string }>;
  runtimeEnvironment?: BridgeRuntimeEnvironmentDescriptor;
  localTestAuthEnabled: boolean;
  currentLocalActorKey: string | null;
  localActorOptions: Array<{ actorKey: string; label: string }>;
}

interface StoredReportListItem {
  id: string;
  campaignId: string;
  campaignName: string;
  versionNumber: number;
  status: 'draft' | 'approved' | 'superseded';
  reportingPeriodStartIso: string;
  reportingPeriodEndIso: string;
  isFictionalTestData: boolean;
  createdByName: string;
  approvedByName: string | null;
  approvedAtIso: string | null;
  createdAtIso: string;
}

interface StaffListResponse {
  locations: Array<{ id: string; name: string }>;
  staff: Array<{
    id: string;
    userId: string;
    displayName: string;
    email: string;
    role: string;
    locationId: string | null;
    locationName: string | null;
    isActive: boolean;
    revokedAtIso: string | null;
  }>;
}

type DashboardTab =
  | 'overview'
  | 'financials'
  | 'inventory'
  | 'loyalty'
  | 'intelligence'
  | 'reports'
  | 'staff';

const OBJECTIVE_LABELS: Record<string, string> = {
  increase_slow_period_traffic: 'Increase slow-period traffic',
  encourage_first_time_visits: 'Encourage first-time visits',
  increase_repeat_visits: 'Increase repeat visits',
  increase_avg_transaction: 'Increase average transaction value',
  promote_specific_products: 'Promote specific products or services',
  encourage_loyalty_enrollment: 'Encourage optional loyalty enrollment',
};

export default function MerchantDashboardClient({
  initialMerchantId,
  initialCampaignId,
  viewer,
  merchantOptions,
  runtimeEnvironment = resolveBridgeRuntimeEnvironment({}),
  localTestAuthEnabled,
  currentLocalActorKey,
  localActorOptions,
}: Props) {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');
  const [merchantId, setMerchantId] = useState(initialMerchantId);
  const [campaignId, setCampaignId] = useState(initialCampaignId);
  const [datasetScope, setDatasetScope] = useState<'all' | 'historical_baseline_only'>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  // Live editable modeling assumptions (never rewrite historical transactions!)
  const [incPct, setIncPct] = useState(60);
  const [marginPct, setMarginPct] = useState(65);
  const [feeDollars, setFeeDollars] = useState('499');
  const [extraExpDollars, setExtraExpDollars] = useState('');
  const [overrideCogsDollars, setOverrideCogsDollars] = useState('');
  const [useCustomAssumptions, setUseCustomAssumptions] = useState(false);

  const [dashboard, setDashboard] = useState<MerchantDashboardAnalyticsPayload | null>(null);
  const [canManageStaff, setCanManageStaff] = useState(false);
  const [reports, setReports] = useState<StoredReportListItem[]>([]);
  const [staffData, setStaffData] = useState<StaffListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [pulseJsonPreview, setPulseJsonPreview] = useState<string | null>(null);
  const [pdfExportError, setPdfExportError] = useState<{ reportId: string; message: string; guidance?: string } | null>(null);
  const fetchVersionRef = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);

  const handleDownloadPdf = async (reportId: string, campaignName: string, versionNumber: number) => {
    setPdfExportError(null);
    try {
      const res = await fetch(`/api/bridge/reports/${reportId}/pdf?format=pdf`, { cache: 'no-store' });
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/pdf')) {
        const err = await res.json().catch(() => ({}));
        setPdfExportError({
          reportId,
          message: err.error || `PDF export failed (${res.status}).`,
          guidance: err.guidance || 'The approved report snapshot remains intact. Please retry or use HTML Preview.',
        });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `baratrust-${campaignName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-v${versionNumber}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setPdfExportError({
        reportId,
        message: 'Network interruption while downloading the PDF report.',
        guidance: 'The approved report snapshot remains intact. Please retry PDF export.',
      });
    }
  };

  // New staff form (Owner-only)
  const [newStaffName, setNewStaffName] = useState('');
  const [newStaffEmail, setNewStaffEmail] = useState('');
  const [newStaffRole, setNewStaffRole] = useState<'merchant_employee' | 'merchant_manager' | 'merchant_owner'>('merchant_employee');
  const [newStaffLocId, setNewStaffLocId] = useState('');

  useEffect(() => {
    try {
      const saved = localStorage.getItem('baratrust-theme');
      if (saved === 'dark' || saved === 'light') setTheme(saved);
    } catch {}
  }, []);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try {
      localStorage.setItem('baratrust-theme', next);
    } catch {}
  };

  const fetchDashboard = useCallback(async () => {
    if (!merchantId) return;
    const requestVersion = ++fetchVersionRef.current;
    fetchAbortRef.current?.abort();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    fetchAbortRef.current = controller;
    const signal = controller?.signal;

    const cancelResponseBody = (res: Response) => {
      try {
        void res.body?.cancel();
      } catch {
        // ignore body cancellation errors
      }
    };

    setLoading(true);
    setErrorMsg(null);
    try {
      const qs = new URLSearchParams();
      qs.set('merchantId', merchantId);
      if (campaignId) qs.set('campaignId', campaignId);
      if (dateFrom) qs.set('dateFrom', `${dateFrom}T00:00:00Z`);
      if (dateTo) qs.set('dateTo', `${dateTo}T23:59:59Z`);
      if (datasetScope === 'historical_baseline_only') {
        qs.set('datasetScope', 'historical_baseline_only');
      }
      if (useCustomAssumptions) {
        qs.set('incBps', String(Math.round(incPct * 100)));
        qs.set('marginBps', String(Math.round(marginPct * 100)));
        const feeVal = Number.parseFloat(feeDollars);
        if (Number.isFinite(feeVal) && feeVal >= 0) {
          qs.set('feeCents', String(Math.round(feeVal * 100)));
        }
        if (extraExpDollars.trim() !== '') {
          const exVal = Number.parseFloat(extraExpDollars);
          if (Number.isFinite(exVal) && exVal >= 0) {
            qs.set('extraExpCents', String(Math.round(exVal * 100)));
          }
        }
        if (overrideCogsDollars.trim() !== '') {
          const cgVal = Number.parseFloat(overrideCogsDollars);
          if (Number.isFinite(cgVal) && cgVal >= 0) {
            qs.set('overrideCogsCents', String(Math.round(cgVal * 100)));
          }
        }
      }

      const [dashRes, repRes] = await Promise.all([
        fetch(`/api/bridge/merchant/dashboard?${qs.toString()}`, { cache: 'no-store', signal }),
        fetch(
          `/api/bridge/merchant/reports?merchantId=${encodeURIComponent(merchantId)}${campaignId ? `&campaignId=${encodeURIComponent(campaignId)}` : ''}`,
          { cache: 'no-store', signal }
        ),
      ]);

      if (requestVersion !== fetchVersionRef.current) {
        cancelResponseBody(dashRes);
        cancelResponseBody(repRes);
        return;
      }

      if (!dashRes.ok) {
        const err = await dashRes.json().catch(() => ({}));
        cancelResponseBody(repRes);
        if (requestVersion !== fetchVersionRef.current) return;
        setErrorMsg(err.error || `Dashboard request failed (${dashRes.status}).`);
        setDashboard(null);
        return;
      }

      const dashData = await dashRes.json();
      if (requestVersion !== fetchVersionRef.current) {
        cancelResponseBody(repRes);
        return;
      }
      setDashboard(dashData.dashboard);
      setCanManageStaff(Boolean(dashData.viewer?.canManageStaff));
      if (!useCustomAssumptions && dashData.dashboard?.financials?.activeModel?.assumptions) {
        const a = dashData.dashboard.financials.activeModel.assumptions;
        setIncPct(a.incrementalityPercent);
        setMarginPct(a.contributionMarginPercent);
        setFeeDollars((a.campaignFeeCents / 100).toFixed(2));
        setExtraExpDollars((a.additionalMerchantExpensesCents / 100).toFixed(2));
      }

      if (repRes.ok) {
        const repData = await repRes.json();
        if (requestVersion === fetchVersionRef.current) {
          setReports(repData.reports || []);
        }
      } else {
        cancelResponseBody(repRes);
      }

      if (dashData.viewer?.canManageStaff && requestVersion === fetchVersionRef.current) {
        const sRes = await fetch(
          `/api/bridge/merchant/staff?merchantId=${encodeURIComponent(merchantId)}`,
          { cache: 'no-store', signal }
        );
        if (requestVersion !== fetchVersionRef.current) {
          cancelResponseBody(sRes);
          return;
        }
        if (sRes.ok) {
          const sJson = (await sRes.json()) as StaffListResponse;
          if (requestVersion === fetchVersionRef.current) {
            setStaffData(sJson);
            setNewStaffLocId((prev) =>
              prev && sJson.locations.some((l) => l.id === prev)
                ? prev
                : sJson.locations[0]?.id ?? ''
            );
          }
        } else {
          cancelResponseBody(sRes);
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      if (requestVersion === fetchVersionRef.current) {
        setErrorMsg('Unable to load merchant performance dashboard.');
      }
    } finally {
      if (requestVersion === fetchVersionRef.current) {
        setLoading(false);
      }
    }
  }, [
    merchantId,
    campaignId,
    dateFrom,
    dateTo,
    datasetScope,
    useCustomAssumptions,
    incPct,
    marginPct,
    feeDollars,
    extraExpDollars,
    overrideCogsDollars,
  ]);

  useEffect(() => {
    void fetchDashboard();
    return () => {
      fetchAbortRef.current?.abort();
    };
  }, [fetchDashboard]);

  const applyScenarioPreset = (pct: number) => {
    setIncPct(pct);
    setUseCustomAssumptions(true);
  };

  const handleTogglePause = async (action: 'pause' | 'resume') => {
    if (!dashboard?.scope.campaignId) return;
    setActionNotice(null);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/bridge/merchant/dashboard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          merchantId,
          campaignId: dashboard.scope.campaignId,
          action,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(data.error || 'Could not update campaign status.');
        return;
      }
      setActionNotice(`Campaign ${action === 'pause' ? 'paused' : 'resumed'} cleanly.`);
      await fetchDashboard();
    } catch {
      setErrorMsg('Connection error while updating campaign status.');
    }
  };

  const handleStaffUpsert = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionNotice(null);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/bridge/merchant/staff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          merchantId,
          action: 'upsert_member',
          displayName: newStaffName,
          email: newStaffEmail,
          role: newStaffRole,
          locationId: newStaffRole === 'merchant_owner' ? null : newStaffLocId || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(data.error || 'Failed to add staff member.');
        return;
      }
      setNewStaffName('');
      setNewStaffEmail('');
      setActionNotice('Authorized staff member saved.');
      await fetchDashboard();
    } catch {
      setErrorMsg('Connection error while saving staff member.');
    }
  };

  const handleStaffToggleActive = async (membershipId: string, currentlyActive: boolean) => {
    setActionNotice(null);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/bridge/merchant/staff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          merchantId,
          action: currentlyActive ? 'revoke_member' : 'reactivate_member',
          membershipId,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(data.error || 'Failed to update staff status.');
        return;
      }
      setActionNotice(currentlyActive ? 'Staff access revoked.' : 'Staff access reactivated.');
      await fetchDashboard();
    } catch {
      setErrorMsg('Connection error while updating staff status.');
    }
  };

  const handleLoadPulseExport = async () => {
    setErrorMsg(null);
    try {
      const qs = new URLSearchParams({ merchantId });
      if (campaignId) qs.set('campaignId', campaignId);
      const res = await fetch(`/api/bridge/merchant/pulse-export?${qs.toString()}`, {
        cache: 'no-store',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(json.error || 'Failed to generate Business Pulse handoff export.');
        return;
      }
      setPulseJsonPreview(JSON.stringify(json, null, 2));
    } catch {
      setErrorMsg('Connection error while loading Business Pulse handoff export.');
    }
  };

  const handleSwitchLocalActor = (actorKey: string) => {
    document.cookie = `bt_local_staff_actor=${encodeURIComponent(actorKey)}; path=/; SameSite=Lax`;
    window.location.reload();
  };

  const isDark = theme === 'dark';
  const pageBg = isDark ? 'bg-[#0C1411] text-[#EDF3EF]' : 'bg-[#F5F2EB] text-[#10251C]';
  const cardBg = isDark
    ? 'bg-[#13211B] border-[#253B31] text-[#EDF3EF]'
    : 'bg-white border-[#D6DFD9] text-[#10251C]';
  const mutedText = isDark ? 'text-[#A6BDB1]' : 'text-[#4B6156]';
  const subCardBg = isDark
    ? 'bg-[#0F1B16] border-[#22352C]'
    : 'bg-[#F8FAF8] border-[#DCE5DF]';

  const rec = dashboard?.financials.recorded;
  const active = dashboard?.financials.activeModel;
  const bi = dashboard?.intelligence;

  return (
    <div className={`min-h-screen w-full overflow-x-hidden ${pageBg}`} data-theme={theme}>
      {/* Top Bar */}
      <div
        role="banner"
        className={`sticky top-0 z-30 border-b ${
          isDark ? 'border-[#253B31] bg-[#0D1813]/95' : 'border-[#D6DFD9] bg-[#10251C] text-white'
        }`}
      >
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#7BE0B8] font-bold text-[#0E241B]">
              B
            </span>
            <div className="min-w-0">
              <p className="text-[11px] font-bold uppercase tracking-widest text-[#7BE0B8]">
                BaraTrust Bridge · Merchant Performance Dashboard
              </p>
              <p className="break-words text-sm font-bold leading-snug text-white">
                {dashboard?.merchant.businessName || 'Merchant Analytics'} ·{' '}
                <span className="font-normal text-emerald-100/80">{viewer.displayName}</span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {viewer.isBaratrustAdmin && (
              <Link
                href="/internal/bridge"
                className="inline-flex min-h-[40px] items-center rounded-lg border border-emerald-300/40 bg-emerald-400/15 px-3 py-1.5 text-xs font-bold text-[#7BE0B8] hover:bg-emerald-400/25"
              >
                Operator Console
              </Link>
            )}
            <Link
              href="/merchant/redeem"
              className="inline-flex min-h-[40px] items-center rounded-lg border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-bold text-white hover:bg-white/20"
            >
              Counter Redemption
            </Link>
            <button
              type="button"
              id="bridge-theme-toggle"
              onClick={toggleTheme}
              className="min-h-[40px] rounded-lg border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20"
            >
              {isDark ? 'Day Mode' : 'Night Mode'}
            </button>
            <BridgeAuthActionButton
              mode="sign_out"
              returnTo="/merchant/dashboard"
              label="Sign Out"
              busyLabel="Signing Out..."
              isLocalSyntheticSession={localTestAuthEnabled && Boolean(currentLocalActorKey)}
              testId="dashboard-sign-out-button"
              className="min-h-[40px] rounded-lg border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-bold text-white hover:bg-white/20 disabled:opacity-60"
            />
          </div>
        </div>
      </div>

      <main className="mx-auto max-w-7xl px-4 pb-16 pt-5 sm:px-6 space-y-5">
        {/* Environment-Accurate Disclosure Banner + Local Actor Switcher */}
        <div
          data-testid="bridge-dashboard-env-banner"
          data-runtime-env={runtimeEnvironment.mode}
          className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-2.5 text-xs ${
            runtimeEnvironment.dashboardBannerTone === 'emerald'
              ? isDark
                ? 'border-emerald-400/35 bg-emerald-500/10 text-emerald-200'
                : 'border-emerald-300 bg-emerald-50 text-emerald-950'
              : runtimeEnvironment.dashboardBannerTone === 'neutral'
                ? isDark
                  ? 'border-[#253B31] bg-[#13211B] text-[#C8D8CF]'
                  : 'border-[#D6DFD9] bg-white text-[#10251C]'
                : isDark
                  ? 'border-amber-400/35 bg-amber-500/10 text-amber-200'
                  : 'border-amber-300 bg-amber-50 text-amber-950'
          }`}
        >
          <span>
            <strong>{runtimeEnvironment.dashboardBannerTitle}</strong>{' '}
            {runtimeEnvironment.dashboardBannerBody}
          </span>
          {localTestAuthEnabled && localActorOptions.length > 0 && (
            <label className="flex items-center gap-2 font-semibold">
              <span>Test Actor:</span>
              <select
                aria-label="Switch local test actor"
                value={currentLocalActorKey || ''}
                onChange={(e) => handleSwitchLocalActor(e.target.value)}
                className="rounded-lg border border-amber-400/60 bg-white px-2 py-1 text-xs text-slate-900"
              >
                {localActorOptions.map((a) => (
                  <option key={a.actorKey} value={a.actorKey}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {/* Filter Bar: Merchant (Admin), Campaign, Date Range, Dataset Scope */}
        <section className={`rounded-2xl border p-4 shadow-xs ${cardBg}`}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {viewer.isBaratrustAdmin && merchantOptions.length > 0 && (
              <label className="block text-xs font-semibold">
                <span className={mutedText}>Merchant</span>
                <select
                  aria-label="Select merchant"
                  value={merchantId}
                  onChange={(e) => {
                    setMerchantId(e.target.value);
                    setCampaignId('');
                    setUseCustomAssumptions(false);
                    setNewStaffLocId('');
                    setPulseJsonPreview(null);
                    setPdfExportError(null);
                  }}
                  className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                >
                  {merchantOptions.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="block text-xs font-semibold">
              <span className={mutedText}>Campaign Scope</span>
              <select
                aria-label="Select campaign"
                value={campaignId}
                onChange={(e) => {
                  setCampaignId(e.target.value);
                  setUseCustomAssumptions(false);
                }}
                className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                <option value="">All Campaigns (Merchant-Wide Summary)</option>
                {(dashboard?.availableCampaigns || []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.status})
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs font-semibold">
              <span className={mutedText}>From Date</span>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              />
            </label>

            <label className="block text-xs font-semibold">
              <span className={mutedText}>To Date</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              />
            </label>

            <label className="block text-xs font-semibold">
              <span className={mutedText}>Dataset Separation</span>
              <select
                aria-label="Dataset scope"
                value={datasetScope}
                onChange={(e) =>
                  setDatasetScope(e.target.value as 'all' | 'historical_baseline_only')
                }
                className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                <option value="all">All Recorded Transactions</option>
                <option value="historical_baseline_only">Clean Historical Baseline Only</option>
              </select>
            </label>
          </div>

          {dashboard?.scope.campaignId && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/60 pt-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-emerald-600/15 px-2.5 py-0.5 font-bold text-emerald-700 dark:text-emerald-300">
                  Status: {dashboard.scope.campaignStatus.toUpperCase()}
                </span>
                <span className={mutedText}>
                  Objective: {OBJECTIVE_LABELS[dashboard.scope.businessObjective] || dashboard.scope.businessObjective}
                </span>
                <span className={mutedText}>· TZ: {dashboard.scope.businessTimezone}</span>
              </div>
              <div className="flex items-center gap-2">
                {dashboard.scope.campaignStatus === 'active' && (
                  <button
                    type="button"
                    onClick={() => handleTogglePause('pause')}
                    className="rounded-lg border border-amber-500/60 bg-amber-500/10 px-3 py-1 font-bold text-amber-800 dark:text-amber-200 hover:bg-amber-500/20"
                  >
                    Pause Campaign
                  </button>
                )}
                {dashboard.scope.campaignStatus === 'paused' && (
                  <button
                    type="button"
                    onClick={() => handleTogglePause('resume')}
                    className="rounded-lg bg-[#1F7F60] px-3 py-1 font-bold text-white hover:bg-[#19664D]"
                  >
                    Resume Campaign
                  </button>
                )}
              </div>
            </div>
          )}
        </section>

        {errorMsg && (
          <div role="alert" className="rounded-xl border border-red-400 bg-red-50 px-4 py-3 text-sm font-semibold text-red-900">
            {errorMsg}
          </div>
        )}
        {actionNotice && (
          <div role="status" className="rounded-xl border border-emerald-400 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-900">
            {actionNotice}
          </div>
        )}

        {/* Section Tabs */}
        <div role="tablist" aria-label="Dashboard sections" className="flex flex-wrap gap-2">
          {(
            [
              ['overview', 'Owner Overview'],
              ['financials', 'Financial Model & Scenarios'],
              ['inventory', 'Inventory & Exposure'],
              ['loyalty', 'Loyalty & Repeat Visits'],
              ['intelligence', 'Business Intelligence'],
              ['reports', `Approved Reports (${reports.length})`],
              ...(canManageStaff ? ([['staff', 'Authorized Staff']] as const) : []),
            ] as Array<[DashboardTab, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeTab === key}
              data-testid={`merchant-tab-${key}`}
              onClick={() => setActiveTab(key)}
              className={`min-h-[40px] rounded-xl px-4 py-2 text-xs font-bold transition ${
                activeTab === key
                  ? 'bg-[#143B2E] text-white shadow-xs'
                  : isDark
                    ? 'border border-[#253B31] bg-[#13211B] text-[#C8D8CF] hover:bg-[#1A2D25]'
                    : 'border border-[#D6DFD9] bg-white text-[#10251C] hover:bg-emerald-50'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {loading || !dashboard || !rec || !active || !bi ? (
          <div className={`rounded-2xl border p-8 text-center text-sm ${cardBg}`}>
            {runtimeEnvironment.dashboardLoadingLabel}
          </div>
        ) : (
          <>
            {/* TAB 1: OWNER OVERVIEW — ANSWERS ALL 8 BUSINESS-OWNER QUESTIONS */}
            {activeTab === 'overview' && (
              <div className="space-y-5">
                {/* Plain-English Verdict Banner */}
                <section className={`rounded-2xl border p-5 ${cardBg}`}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wider text-[#1F7F60] dark:text-[#7BE0B8]">
                        Should we run this campaign again? · BaraTrust Assessment
                      </p>
                      <h1
                        className="mt-1 text-xl font-extrabold sm:text-2xl"
                        style={{ color: isDark ? '#F3F7F4' : '#10251C' }}
                      >
                        {bi.verdictLabel}
                      </h1>
                      <p className={`mt-1.5 text-sm leading-relaxed ${mutedText}`}>
                        {bi.verdictSummary}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActiveTab('intelligence')}
                      className="rounded-xl bg-[#143B2E] px-4 py-2 text-xs font-bold text-white hover:bg-[#1C503F]"
                    >
                      View Full Assessment →
                    </button>
                  </div>
                </section>

                {/* 8 Business-Owner Question KPI Grid */}
                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
                  <KpiCard
                    cardBg={cardBg}
                    mutedText={mutedText}
                    label="How many participated?"
                    value={formatPluralCount(dashboard.funnel.uniqueParticipants, 'session')}
                    sub={
                      dashboard.funnel.campaignViewsAvailable === false
                        ? 'Page views unavailable · anonymous session estimate'
                        : `${formatPluralCount(dashboard.funnel.campaignViews, 'view')} · anonymous session estimate`
                    }
                    badge="VERIFIED"
                  />
                  <KpiCard
                    cardBg={cardBg}
                    mutedText={mutedText}
                    label="Rewards issued & came in?"
                    value={`${rec.completedTransactionCount} of ${dashboard.funnel.rewardsIssued}`}
                    sub={
                      dashboard.funnel.completedVisitRatePercent !== null &&
                      dashboard.funnel.completedVisitRatePercent !== undefined
                        ? `${dashboard.funnel.completedVisitRatePercent}% completed visits${dashboard.funnel.rewardsRedeemed !== rec.completedTransactionCount ? ` (${dashboard.funnel.rewardsRedeemed} scanned incl. voids/refunds)` : ''}`
                        : dashboard.funnel.redemptionRatePercent !== null
                          ? `${dashboard.funnel.redemptionRatePercent}% redemption rate`
                          : 'No rewards issued yet'
                    }
                    badge="VERIFIED"
                  />
                  <KpiCard
                    cardBg={cardBg}
                    mutedText={mutedText}
                    label="Sales during redemptions?"
                    value={formatMoneyCents(rec.associatedTransactionRevenueCents)}
                    sub={`Net paid (Subtotals ${formatMoneyCents(rec.preDiscountSubtotalCents)} − ${formatMoneyCents(rec.customerBillDiscountsCents)} bill discounts)`}
                    badge="VERIFIED"
                  />
                  <KpiCard
                    cardBg={cardBg}
                    mutedText={mutedText}
                    label="What did it cost?"
                    value={formatMoneyCents(active.totalCampaignCostCents)}
                    sub={`Discounts ${formatMoneyCents(rec.customerBillDiscountsCents)} + Fulfillment ${formatMoneyCents(active.assumptions.physicalFulfillmentCostCents)} + Fee ${formatMoneyCents(active.assumptions.campaignFeeCents)} + Extra ${formatMoneyCents(active.assumptions.additionalMerchantExpensesCents)}`}
                    badge="COST"
                  />
                  <KpiCard
                    cardBg={cardBg}
                    mutedText={mutedText}
                    label="Est. additional business?"
                    value={formatMoneyCents(active.estimatedIncrementalRevenueCents)}
                    sub={`Modeled at ${active.assumptions.incrementalityPercent}% est. additional sales`}
                    badge="MODELED"
                  />
                  <KpiCard
                    cardBg={cardBg}
                    mutedText={mutedText}
                    label="Financially worthwhile?"
                    value={
                      !bi.sufficientEvidence
                        ? 'Too Early'
                        : active.structuralBreakEvenAnalysis
                          ? `${formatMoneyCents(active.structuralBreakEvenAnalysis.modeledProfitAt100PctCents)} (100%)`
                          : formatMoneyCents(active.estimatedCampaignProfitCents)
                    }
                    sub={
                      !bi.sufficientEvidence
                        ? `${rec.completedTransactionCount} of ${bi.minimumRedemptionsForActionableReview} guideline visits · illustrative only`
                        : active.structuralBreakEvenAnalysis
                          ? `Cannot break even at current volume · 60% est: ${formatMoneyCents(active.estimatedCampaignProfitCents)}`
                          : active.estimatedRoiPercent !== null
                            ? `Est. ROI ${active.estimatedRoiPercent}% · Break-even ${active.breakEvenIncrementalityPercent ?? 'N/A'}%`
                            : 'No costs / insufficient data'
                    }
                    badge="MODELED"
                  />
                  <KpiCard
                    cardBg={cardBg}
                    mutedText={mutedText}
                    label="Average visit & party size"
                    value={formatMoneyCents(rec.averageQualifyingTransactionCents)}
                    sub={
                      rec.averagePartySize !== null
                        ? `Avg party ${rec.averagePartySize} · ${formatPluralCount(rec.voidedTransactionCount, 'void')} · ${formatPluralCount(rec.refundedTransactionCount, 'refund')}`
                        : 'No completed visits yet'
                    }
                    badge="VERIFIED"
                  />
                  <KpiCard
                    cardBg={cardBg}
                    mutedText={mutedText}
                    label="Customer mix & repeats"
                    value={`${rec.newCustomerCount} new · ${rec.returningCustomerCount} ret.`}
                    sub={
                      (() => {
                        const sbCount = dashboard.loyalty.sameBrowserRepeatRedemptionsCount ?? 0;
                        const sbRev = dashboard.loyalty.sameBrowserRepeatRevenueCents ?? 0;
                        const linkedAvail =
                          dashboard.loyalty.verifiedLinkedRepeatTrackingAvailable ??
                          (dashboard.loyalty.loyaltyMode !== 'none' ||
                            rec.confirmedSubsequentVisitCount > 0);
                        const linkedText = linkedAvail
                          ? `${formatPluralCount(rec.confirmedSubsequentVisitCount, 'verified linked repeat')} (${formatMoneyCents(rec.confirmedSubsequentVisitRevenueCents)})`
                          : 'Verified linked repeats: unavailable';
                        return `${formatPluralCount(sbCount, 'same-browser repeat')} (${formatMoneyCents(sbRev)}) · ${linkedText}`;
                      })()
                    }
                    badge="VERIFIED"
                  />
                </div>

                {/* Accessible Charts Row: Funnel + Daily Performance */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <section className={`rounded-2xl border p-5 ${cardBg}`}>
                    <h2 className="text-base font-bold">Participation &amp; Redemption Funnel</h2>
                    <p className={`mt-0.5 text-xs ${mutedText}`}>
                      {dashboard.funnel.uniqueParticipantsLimitationNote}
                    </p>
                    <div className="mt-4 space-y-3">
                      {[
                        {
                          label: 'Campaign Views',
                          val: dashboard.funnel.campaignViews,
                          display:
                            dashboard.funnel.campaignViewsAvailable === false
                              ? 'Unavailable'
                              : String(dashboard.funnel.campaignViews),
                        },
                        {
                          label: 'Unique Browser Sessions',
                          val: dashboard.funnel.uniqueParticipants,
                          display: String(dashboard.funnel.uniqueParticipants),
                        },
                        {
                          label: 'Rewards Issued',
                          val: dashboard.funnel.rewardsIssued,
                          display: String(dashboard.funnel.rewardsIssued),
                        },
                        {
                          label: 'Verified Completed Visits',
                          val: rec.completedTransactionCount,
                          display: String(rec.completedTransactionCount),
                        },
                      ].map((row) => {
                        const maxVal = Math.max(
                          1,
                          dashboard.funnel.campaignViewsAvailable === false
                            ? 0
                            : dashboard.funnel.campaignViews,
                          dashboard.funnel.uniqueParticipants,
                          dashboard.funnel.rewardsIssued
                        );
                        const pct =
                          row.display === 'Unavailable'
                            ? 0
                            : Math.min(100, Math.round((row.val / maxVal) * 100));
                        return (
                          <div key={row.label}>
                            <div className="flex justify-between text-xs font-semibold">
                              <span>{row.label}</span>
                              <span>{row.display}</span>
                            </div>
                            <div className="mt-1 h-3 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                              <div
                                className="h-full rounded-full bg-[#1F7F60]"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>

                  <section className={`rounded-2xl border p-5 ${cardBg}`}>
                    <h2 className="text-base font-bold">Daily Campaign Performance</h2>
                    {dashboard.dailyPerformance.length === 0 ? (
                      <p className={`mt-6 rounded-xl border p-5 text-center text-xs ${subCardBg} ${mutedText}`}>
                        No daily issuance or transaction activity recorded for this filter yet.
                      </p>
                    ) : (
                      <div className="mt-3 overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead>
                            <tr className={`border-b ${mutedText}`}>
                              <th className="py-2 pr-3">Date</th>
                              <th className="py-2 pr-3 text-right">Issued</th>
                              <th className="py-2 pr-3 text-right">Redeemed</th>
                              <th className="py-2 text-right">Net-Paid Rev.</th>
                            </tr>
                          </thead>
                          <tbody>
                            {dashboard.dailyPerformance.map((d) => (
                              <tr key={d.dateIso} className="border-b border-slate-200/40">
                                <td className="py-2 pr-3 font-mono font-semibold">{d.dateIso}</td>
                                <td className="py-2 pr-3 text-right">{d.issuedCount}</td>
                                <td className="py-2 pr-3 text-right font-bold">{d.redemptionCount}</td>
                                <td className="py-2 text-right font-semibold">
                                  {formatMoneyCents(d.netPaidCents)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                </div>

                {/* Redemption Timing & Reward Popularity */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <section className={`rounded-2xl border p-5 ${cardBg}`}>
                    <h2 className="text-base font-bold">Redemption Timing</h2>
                    {dashboard.timingBuckets.length === 0 ? (
                      <p className={`mt-4 rounded-xl border p-4 text-xs ${subCardBg} ${mutedText}`}>
                        No completed redemptions yet to show timing concentration.
                      </p>
                    ) : (
                      <div className="mt-3 space-y-2.5">
                        {dashboard.timingBuckets.map((b) => {
                          const maxC = Math.max(
                            1,
                            ...dashboard.timingBuckets.map((x) => x.redemptionCount)
                          );
                          return (
                            <div key={b.label}>
                              <div className="flex justify-between text-xs font-semibold">
                                <span>{b.label}</span>
                                <span>
                                  {formatPluralCount(b.redemptionCount, 'visit')} · {formatMoneyCents(b.netPaidCents)}
                                </span>
                              </div>
                              <div className="mt-1 h-2.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                                <div
                                  className="h-full rounded-full bg-amber-500"
                                  style={{
                                    width: `${Math.round((b.redemptionCount / maxC) * 100)}%`,
                                  }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  <section className={`rounded-2xl border p-5 ${cardBg}`}>
                    <h2 className="text-base font-bold">Reward Popularity</h2>
                    {dashboard.inventory.rewards.length === 0 ? (
                      <p className={`mt-4 rounded-xl border p-4 text-xs ${subCardBg} ${mutedText}`}>
                        No rewards configured for this scope.
                      </p>
                    ) : (
                      <div className="mt-3 space-y-2.5">
                        {dashboard.inventory.rewards.map((r) => (
                          <div
                            key={r.rewardDefinitionId}
                            className={`rounded-xl border p-3 text-xs ${subCardBg}`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <strong className="text-sm">{r.title}</strong>
                              <span className="font-mono font-bold">
                                {r.redeemedCount} / {r.issuedCount} redeemed
                              </span>
                            </div>
                            <p className={`mt-1 ${mutedText}`}>
                              Net-paid revenue: {formatMoneyCents(r.associatedNetPaidRevenueCents)} ·{' '}
                              {r.isPriceDiscount
                                ? `Bill discounts: ${formatMoneyCents(r.actualCustomerDiscountCents)} (COGS $0.00)`
                                : `Physical COGS: ${formatMoneyCents(r.actualPhysicalFulfillmentCostCents)}`}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </div>
              </div>
            )}

            {/* TAB 2: FINANCIAL MODEL & EDITABLE ASSUMPTIONS */}
            {activeTab === 'financials' && (
              <div className="space-y-5">
                <section className={`rounded-2xl border p-5 ${cardBg}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-lg font-bold">
                        Profit &amp; Break-Even Model (Counterfactual Model B)
                      </h2>
                      <p className={`text-xs ${mutedText}`}>
                        Applies your pre-promotion profit margin to estimated new full-price sales, then deducts 100% of customer discounts, reward item costs, and campaign fees once (never double-counted). Editing assumptions only updates estimates and never alters recorded transactions.
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {[
                        { label: 'Scenario A (30%)', pct: 30 },
                        { label: 'Scenario B (60%)', pct: 60 },
                        { label: 'Scenario C (80%)', pct: 80 },
                      ].map((s) => (
                        <button
                          key={s.pct}
                          type="button"
                          data-testid={`scenario-btn-${s.pct}`}
                          onClick={() => applyScenarioPreset(s.pct)}
                          className={`min-h-[40px] rounded-lg px-3 py-1.5 text-xs font-bold ${
                            Math.round(incPct) === s.pct
                              ? 'bg-[#143B2E] text-white'
                              : 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-100'
                          }`}
                        >
                          {s.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Editable Assumption Inputs */}
                  <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
                    <label className="block text-xs font-semibold">
                      <span className={mutedText}>Est. New-Sales Share (%)</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={incPct}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setIncPct(Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 0);
                          setUseCustomAssumptions(true);
                        }}
                        className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                      <span className={`mt-0.5 block text-[10px] font-normal ${mutedText}`}>
                        Assumed incrementality
                      </span>
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={mutedText}>Pre-Promo Profit Margin (%)</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={marginPct}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setMarginPct(Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 0);
                          setUseCustomAssumptions(true);
                        }}
                        className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                      <span className={`mt-0.5 block text-[10px] font-normal ${mutedText}`}>
                        Contribution margin before discounts
                      </span>
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={mutedText}>BaraTrust Campaign Fee ($)</span>
                      <input
                        type="number"
                        min={0}
                        step="1"
                        value={feeDollars}
                        onChange={(e) => {
                          setFeeDollars(e.target.value);
                          setUseCustomAssumptions(true);
                        }}
                        className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                      <span
                        data-testid="bridge-campaign-fee-scope-note"
                        className={`mt-0.5 block text-[10px] font-normal ${mutedText}`}
                      >
                        {dashboard.scope.mode === 'merchant_wide' && dashboard.availableCampaigns.length > 1
                          ? `Combined across ${formatPluralCount(dashboard.availableCampaigns.length, 'campaign')} — select 1 campaign above to isolate`
                          : 'Single-campaign service fee'}
                      </span>
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={mutedText}>Additional Merchant Expenses ($)</span>
                      <input
                        type="number"
                        min={0}
                        step="1"
                        value={extraExpDollars}
                        onChange={(e) => {
                          setExtraExpDollars(e.target.value);
                          setUseCustomAssumptions(true);
                        }}
                        className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                      <span className={`mt-0.5 block text-[10px] font-normal ${mutedText}`}>
                        Optional outside ads or signage
                      </span>
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={mutedText}>What-If Reward Item Cost ($)</span>
                      <input
                        type="number"
                        min={0}
                        step="0.5"
                        placeholder={`Recorded: ${(rec.recordedPhysicalFulfillmentCostCents / 100).toFixed(2)}`}
                        value={overrideCogsDollars}
                        onChange={(e) => {
                          setOverrideCogsDollars(e.target.value);
                          setUseCustomAssumptions(true);
                        }}
                        className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                      <span className={`mt-0.5 block text-[10px] font-normal ${mutedText}`}>
                        Physical item cost override only
                      </span>
                    </label>
                  </div>

                  {/* Recorded vs Modeled Side-by-Side Table */}
                  <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <div className={`rounded-xl border p-4 ${subCardBg}`}>
                      <h3 className="text-sm font-bold">
                        Recorded Ledger Totals (Immutable Verified Records)
                      </h3>
                      <dl className="mt-3 space-y-2 text-xs">
                        <LedgerRow label="Pre-discount order subtotals" val={formatMoneyCents(rec.preDiscountSubtotalCents)} />
                        <LedgerRow label="Customer bill discounts (shown separately — never double-counted)" val={`-${formatMoneyCents(rec.customerBillDiscountsCents)}`} />
                        <LedgerRow label="Sales recorded during reward redemptions (Net Paid)" val={formatMoneyCents(rec.actualNetPaidCents)} bold />
                        <LedgerRow label="Reward fulfillment cost (completed visits)" val={formatMoneyCents(rec.completedPhysicalFulfillmentCostCents)} />
                        <LedgerRow label="Unrecoverable reward fulfillment cost on refunded visits" val={formatMoneyCents(rec.refundedIncurredFulfillmentCostCents)} />
                        <LedgerRow label="Voided recoverable item cost (excluded from cost)" val={formatMoneyCents(rec.voidedRecoveredFulfillmentCostCents)} />
                        <LedgerRow label="Total recorded reward fulfillment cost" val={formatMoneyCents(rec.recordedPhysicalFulfillmentCostCents)} bold />
                      </dl>
                    </div>

                    <div className={`rounded-xl border p-4 ${subCardBg}`}>
                      <h3 className="text-sm font-bold">
                        Modeled Outcome ({active.scenarioLabel} · Model B Default)
                      </h3>
                      <dl className="mt-3 space-y-2 text-xs">
                        <LedgerRow label={`Estimated additional pre-discount sales (${active.assumptions.incrementalityPercent}% share)`} val={formatMoneyCents(active.estimatedIncrementalRevenueCents)} />
                        <LedgerRow label={`Estimated gross contribution (${active.assumptions.contributionMarginPercent}% pre-promo margin)`} val={formatMoneyCents(active.estimatedIncrementalContributionCents)} />
                        {rec.customerBillDiscountsCents > 0 && (
                          <>
                            <LedgerRow label="Customer discounts on incremental visits" val={`-${formatMoneyCents(active.discountsOnIncrementalVisitsCents)}`} />
                            <LedgerRow label="Displaced full-price discounts on non-incremental visits" val={`-${formatMoneyCents(active.displacedFullPriceDiscountsCents)}`} />
                          </>
                        )}
                        <LedgerRow label="Total promotional &amp; campaign expenses (deducted once)" val={formatMoneyCents(active.totalCampaignCostCents)} />
                        <LedgerRow label="Estimated campaign profit / loss (Model B)" val={formatMoneyCents(active.estimatedCampaignProfitCents)} bold />
                        <LedgerRow label="Estimated return (Model B)" val={active.estimatedRoiPercent !== null ? `${active.estimatedRoiPercent}%` : 'N/A (zero costs)'} bold />
                        <LedgerRow label="Break-even additional pre-discount sales needed" val={formatMoneyCents(active.breakEvenIncrementalRevenueCents)} />
                        <LedgerRow label="Break-even share of pre-discount sales" val={active.breakEvenIncrementalityPercent !== null ? `${active.breakEvenIncrementalityPercent}%` : 'N/A (zero sales or margin)'} />
                      </dl>
                      {rec.customerBillDiscountsCents > 0 && (
                        <p className={`mt-3 border-t border-slate-200/60 pt-2 text-[11px] ${mutedText}`}>
                          <strong>Model A (Legacy Net-Paid Comparison):</strong> Applying margin to net-paid sales ({formatMoneyCents(rec.actualNetPaidCents)}) would show{' '}
                          <strong>{formatMoneyCents(active.modelAComparison.estimatedCampaignProfitCents)}</strong> (overstating profit by{' '}
                          <strong>{formatMoneyCents(active.modelAComparison.overstatementGapVsModelBCents)}</strong> because displaced full-price discounts are omitted). BaraTrust defaults to Model B so merchant profitability is never overstated.
                        </p>
                      )}
                    </div>
                  </div>

                  {active.structuralBreakEvenAnalysis && (
                    <div
                      data-testid="bridge-breakeven-warning-card"
                      className="mt-4 rounded-xl border border-red-300 bg-red-50/90 p-4 text-xs text-red-950"
                    >
                      <p className="font-bold text-sm text-red-900">
                        Break-Even Exceeds 100% — Recorded Volume Cannot Break Even Under Current Costs
                      </p>
                      <p
                        data-testid="bridge-breakeven-ceiling-explanation"
                        className="mt-1 leading-relaxed"
                      >
                        {buildBreakEvenCeilingExplanation(rec, active)}
                      </p>
                      <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                        <div className="rounded-lg border border-red-200 bg-white p-2.5">
                          <p className="text-[10px] font-bold uppercase text-red-800">Pre-Discount Sales Gap</p>
                          <p className="mt-0.5 font-extrabold text-slate-900">+{formatMoneyCents(active.structuralBreakEvenAnalysis.additionalQualifyingRevenueNeededAt100PctCents)}</p>
                          <p className="text-[10px] text-slate-600">Holding recorded costs fixed (+{formatMoneyCents(active.structuralBreakEvenAnalysis.additionalRevenueNeededAtBaseline60PctCents)} at 60%)</p>
                        </div>
                        <div className="rounded-lg border border-red-200 bg-white p-2.5">
                          <p className="text-[10px] font-bold uppercase text-red-800">Visits Needed to Break Even</p>
                          <p className="mt-0.5 font-extrabold text-slate-900">{active.structuralBreakEvenAnalysis.estimatedVisitsRequiredAt100Pct !== null ? formatPluralCount(active.structuralBreakEvenAnalysis.estimatedVisitsRequiredAt100Pct, 'visit') : 'Unreachable'}</p>
                          <p className="text-[10px] text-slate-600">100%: {active.structuralBreakEvenAnalysis.estimatedVisitsRequiredAt100Pct ?? 'N/A'} · 60%: {active.structuralBreakEvenAnalysis.estimatedVisitsRequiredAtBaseline60Pct ?? 'N/A'} · 30%: {active.structuralBreakEvenAnalysis.estimatedVisitsRequiredAtConservative30Pct ?? 'N/A'}</p>
                        </div>
                        <div className="rounded-lg border border-red-200 bg-white p-2.5">
                          <p className="text-[10px] font-bold uppercase text-red-800">Avg. Pre-Discount Order</p>
                          <p className="mt-0.5 font-extrabold text-slate-900">{formatMoneyCents(active.structuralBreakEvenAnalysis.requiredAvgTransactionAt100PctCents)}</p>
                          <p className="text-[10px] text-slate-600">At current {formatPluralCount(rec.completedTransactionCount, 'visit')} (100%)</p>
                        </div>
                        <div className="rounded-lg border border-red-200 bg-white p-2.5">
                          <p className="text-[10px] font-bold uppercase text-red-800">Max Sustainable Cost</p>
                          <p className="mt-0.5 font-extrabold text-slate-900">{formatMoneyCents(active.structuralBreakEvenAnalysis.maxSustainableCampaignCostAt100PctCents)}</p>
                          <p className="text-[10px] text-slate-600">At 100% ({formatMoneyCents(active.structuralBreakEvenAnalysis.maxSustainableCampaignCostAtBaseline60PctCents)} at 60%)</p>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Scenario A / B / C Comparison Table */}
                  <div className="mt-5 overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className={`border-b ${mutedText}`}>
                          <th className="py-2 pr-3">Comparison Scenario (Modeled Estimates)</th>
                          <th className="py-2 pr-3 text-right">Est. Inc. Rev.</th>
                          <th className="py-2 pr-3 text-right">Est. Contribution</th>
                          <th className="py-2 pr-3 text-right">Total Cost</th>
                          <th className="py-2 pr-3 text-right">Est. Profit</th>
                          <th className="py-2 text-right">Est. ROI</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[
                          dashboard.financials.scenarios.scenarioA,
                          dashboard.financials.scenarios.scenarioB,
                          dashboard.financials.scenarios.scenarioC,
                        ].map((s) => (
                          <tr key={s.scenarioKey} className="border-b border-slate-200/40">
                            <td className="py-2.5 pr-3 font-semibold">{s.scenarioLabel}</td>
                            <td className="py-2.5 pr-3 text-right">{formatMoneyCents(s.estimatedIncrementalRevenueCents)}</td>
                            <td className="py-2.5 pr-3 text-right">{formatMoneyCents(s.estimatedIncrementalContributionCents)}</td>
                            <td className="py-2.5 pr-3 text-right">{formatMoneyCents(s.totalCampaignCostCents)}</td>
                            <td className="py-2.5 pr-3 text-right font-bold">{formatMoneyCents(s.estimatedCampaignProfitCents)}</td>
                            <td className="py-2.5 text-right">{s.estimatedRoiPercent !== null ? `${s.estimatedRoiPercent}%` : 'N/A'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}

            {/* TAB 3: INVENTORY & FINANCIAL EXPOSURE */}
            {activeTab === 'inventory' && (
              <section className={`rounded-2xl border p-5 space-y-4 ${cardBg}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-lg font-bold">Reward Inventory &amp; Financial Exposure</h2>
                    <p className={`text-xs ${mutedText}`}>
                      Stop policy when issuance pauses or caps are reached:{' '}
                      <strong>
                        {dashboard.inventory.existingRewardPolicyOnStop === 'honor_issued_valid'
                          ? 'Previously issued valid rewards remain redeemable until expiration'
                          : 'All redemptions suspended until resumed'}
                      </strong>
                    </p>
                  </div>
                  {dashboard.inventory.inventoryExhausted && (
                    <span className="rounded-full bg-amber-500/20 px-3 py-1 text-xs font-bold text-amber-800 dark:text-amber-200">
                      Issuance Capacity Exhausted
                    </span>
                  )}
                  {dashboard.inventory.budgetWarningReached && !dashboard.inventory.inventoryExhausted && (
                    <span className="rounded-full bg-amber-500/20 px-3 py-1 text-xs font-bold text-amber-800 dark:text-amber-200">
                      Budget Warning Reached ({dashboard.inventory.budgetUtilizationPercent}%)
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className={`rounded-xl border p-3.5 ${subCardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${mutedText}`}>Configured Cap / Remaining</p>
                    <p className="mt-1 text-lg font-extrabold">
                      {dashboard.inventory.configuredTotalCap} / {dashboard.inventory.remainingIssuanceCapacity}
                    </p>
                  </div>
                  <div className={`rounded-xl border p-3.5 ${subCardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${mutedText}`}>Outstanding Eligible</p>
                    <p className="mt-1 text-lg font-extrabold">{dashboard.inventory.totalOutstandingEligible}</p>
                  </div>
                  <div className={`rounded-xl border p-3.5 ${subCardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${mutedText}`}>Outstanding Liability</p>
                    <p className="mt-1 text-lg font-extrabold">
                      {formatMoneyCents(dashboard.inventory.outstandingPotentialLiabilityCents)}
                    </p>
                  </div>
                  <div className={`rounded-xl border p-3.5 ${subCardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${mutedText}`}>Max Remaining Exposure</p>
                    <p className="mt-1 text-lg font-extrabold">
                      {formatMoneyCents(dashboard.inventory.maxRemainingExposureCents)}
                    </p>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className={`border-b ${mutedText}`}>
                        <th className="py-2 pr-3">Reward (Retail Value vs Merchant Cost)</th>
                        <th className="py-2 pr-2 text-right">Cap</th>
                        <th className="py-2 pr-2 text-right">Issued</th>
                        <th className="py-2 pr-2 text-right">Red.</th>
                        <th className="py-2 pr-2 text-right">Exp/Can</th>
                        <th className="py-2 pr-2 text-right">Outst.</th>
                        <th className="py-2 pr-2 text-right">Rem.</th>
                        <th className="py-2 pr-2 text-right">Actual Cost</th>
                        <th className="py-2 text-right">Max Rem. Exp.</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dashboard.inventory.rewards.map((r) => (
                        <tr key={r.rewardDefinitionId} className="border-b border-slate-200/40">
                          <td className="py-2.5 pr-3">
                            <strong>{r.title}</strong>
                            <div className={`text-[11px] ${mutedText}`}>
                              Retail {formatMoneyCents(r.retailValueCents)} ·{' '}
                              {r.isPriceDiscount
                                ? `Discount ${formatMoneyCents(r.discountCents)} (COGS $0)`
                                : `Merchant COGS ${formatMoneyCents(r.physicalCogsCents)}`}
                            </div>
                          </td>
                          <td className="py-2.5 pr-2 text-right">{r.maxInventory}</td>
                          <td className="py-2.5 pr-2 text-right">{r.issuedCount}</td>
                          <td className="py-2.5 pr-2 text-right font-bold">{r.redeemedCount}</td>
                          <td className="py-2.5 pr-2 text-right">{r.expiredCount}/{r.cancelledCount}</td>
                          <td className="py-2.5 pr-2 text-right">{r.outstandingEligibleCount}</td>
                          <td className="py-2.5 pr-2 text-right">{r.remainingIssuanceCapacity}</td>
                          <td className="py-2.5 pr-2 text-right">
                            {formatMoneyCents(r.actualPhysicalFulfillmentCostCents)}
                          </td>
                          <td className="py-2.5 text-right font-semibold">
                            {formatMoneyCents(r.maxRemainingCampaignExposureCents)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* TAB 4: LOYALTY & REPEAT BUSINESS */}
            {activeTab === 'loyalty' && (
              <section className={`rounded-2xl border p-5 space-y-4 ${cardBg}`}>
                <div>
                  <h2 className="text-lg font-bold">Customer Loyalty &amp; Confirmed Repeat Business</h2>
                  <p className={`text-xs ${mutedText}`}>
                    Configured mode: <strong>{formatLoyaltyModeLabel(dashboard.loyalty.loyaltyMode)}</strong>. Declining optional loyalty never invalidates an earned reward.
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className={`rounded-xl border p-3.5 ${subCardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${mutedText}`}>Eligible Non-Member Sign-Up</p>
                    <p className="mt-1 text-lg font-extrabold">
                      {dashboard.loyalty.accepted} / {dashboard.loyalty.eligibleNonMembers}
                    </p>
                    <p className={`text-xs ${mutedText}`}>
                      {dashboard.loyalty.eligibleEnrollmentRatePercent !== null
                        ? `${dashboard.loyalty.eligibleEnrollmentRatePercent}% of eligible non-members`
                        : 'N/A (0 eligible non-members)'}
                    </p>
                  </div>
                  <div className={`rounded-xl border p-3.5 ${subCardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${mutedText}`}>Overall Invitation Conversion</p>
                    <p className="mt-1 text-lg font-extrabold">
                      {dashboard.loyalty.accepted} / {dashboard.loyalty.invitations}
                    </p>
                    <p className={`text-xs ${mutedText}`}>
                      {dashboard.loyalty.overallInvitationConversionPercent !== null
                        ? `${dashboard.loyalty.overallInvitationConversionPercent}% of all invitations`
                        : 'N/A (0 invitations)'}
                    </p>
                  </div>
                  <div className={`rounded-xl border p-3.5 ${subCardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${mutedText}`}>Declined / Existing Members</p>
                    <p className="mt-1 text-lg font-extrabold">
                      {dashboard.loyalty.declined} / {dashboard.loyalty.existingMembers}
                    </p>
                    <p className={`text-xs ${mutedText}`}>Rewards preserved · {dashboard.loyalty.firstTimeVisitorsEnrolled} first-time enrollees</p>
                  </div>
                  <div
                    data-testid="bridge-same-browser-repeat-card"
                    className={`rounded-xl border p-3.5 ${subCardBg}`}
                  >
                    <p className={`text-[11px] font-bold uppercase ${mutedText}`}>
                      Same-Browser Repeat Redemptions
                    </p>
                    <p className="mt-1 text-lg font-extrabold">
                      {dashboard.loyalty.sameBrowserRepeatRedemptionsCount ?? 0}
                    </p>
                    <p className={`text-xs ${mutedText}`}>
                      {formatMoneyCents(dashboard.loyalty.sameBrowserRepeatRevenueCents ?? 0)} associated net sales · anonymous browser continuity only
                    </p>
                  </div>
                  <div
                    data-testid="bridge-verified-linked-repeat-card"
                    className={`rounded-xl border p-3.5 ${subCardBg}`}
                  >
                    <p className={`text-[11px] font-bold uppercase ${mutedText}`}>
                      Verified Linked Repeat Visits
                    </p>
                    {(dashboard.loyalty.verifiedLinkedRepeatTrackingAvailable ??
                      (dashboard.loyalty.loyaltyMode !== 'none' ||
                        dashboard.loyalty.confirmedSubsequentVisitsCount > 0)) ? (
                      <>
                        <p className="mt-1 text-lg font-extrabold">
                          {dashboard.loyalty.confirmedSubsequentVisitsCount}
                        </p>
                        <p className={`text-xs ${mutedText}`}>
                          {formatMoneyCents(dashboard.loyalty.confirmedSubsequentVisitsRevenueCents)} linked repeat sales
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="mt-1 text-lg font-extrabold">Unavailable</p>
                        <p className={`text-xs ${mutedText}`}>
                          Anonymous campaign — no verified customer identity linkage enabled
                        </p>
                      </>
                    )}
                  </div>
                  <div className={`rounded-xl border p-3.5 ${subCardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${mutedText}`}>
                      Staff-Classified Returning
                    </p>
                    <p className="mt-1 text-lg font-extrabold">
                      {rec.returningCustomerCount}
                    </p>
                    <p className={`text-xs ${mutedText}`}>
                      {formatMoneyCents(rec.returningCustomerRevenueCents)} net · {rec.newCustomerCount} new · {rec.unknownCustomerCount} unclassified
                    </p>
                  </div>
                </div>

                {dashboard.loyalty.sameBrowserRepeatCaveatNote && (
                  <p
                    data-testid="bridge-same-browser-repeat-caveat"
                    className={`rounded-xl border p-3.5 text-xs ${subCardBg} ${mutedText}`}
                  >
                    <strong>Same-Browser Repeat Caveat:</strong> {dashboard.loyalty.sameBrowserRepeatCaveatNote}
                  </p>
                )}

                <p className={`rounded-xl border p-3.5 text-xs ${subCardBg} ${mutedText}`}>
                  <strong>Measurement Boundary:</strong> {dashboard.loyalty.identityLimitationNote}
                </p>
              </section>
            )}

            {/* TAB 5: DETERMINISTIC BUSINESS INTELLIGENCE */}
            {activeTab === 'intelligence' && (
              <div className="space-y-4">
                <section className={`rounded-2xl border p-5 ${cardBg}`}>
                  <p className="text-xs font-bold uppercase tracking-wider text-[#1F7F60] dark:text-[#7BE0B8]">
                    Deterministic BaraTrust Assessment · Zero AI Hallucination · Evidence-Tagged
                  </p>
                  <h2 className="mt-1 text-xl font-extrabold">{bi.verdictLabel}</h2>
                  <p className={`mt-1 text-sm ${mutedText}`}>{bi.verdictSummary}</p>

                  <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <div className={`rounded-xl border p-4 ${subCardBg}`}>
                      <h3 className="text-sm font-bold">1. Verified Campaign Observations</h3>
                      <ul className="mt-2.5 space-y-2 text-xs">
                        {bi.verifiedObservations.map((f) => (
                          <li key={f.id}>
                            <span className="mr-1.5 rounded bg-emerald-600/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                              VERIFIED
                            </span>
                            <strong>{f.title}:</strong> {f.detail}
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className={`rounded-xl border p-4 ${subCardBg}`}>
                      <h3 className="text-sm font-bold">2. Commercial Assumptions &amp; Modeled Estimates</h3>
                      <ul className="mt-2.5 space-y-2 text-xs">
                        {bi.commercialAssumptionsAndEstimates.map((f) => (
                          <li key={f.id}>
                            <span className="mr-1.5 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 dark:text-amber-200">
                              MODELED
                            </span>
                            <strong>{f.title}:</strong> {f.detail}
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className={`rounded-xl border p-4 ${subCardBg}`}>
                      <h3 className="text-sm font-bold">3. Potential Opportunities &amp; Hypotheses</h3>
                      {bi.potentialOpportunities.length === 0 ? (
                        <p className={`mt-2 text-xs ${mutedText}`}>
                          No speculative opportunities manufactured for this evidence level.
                        </p>
                      ) : (
                        <ul className="mt-2.5 space-y-2 text-xs">
                          {bi.potentialOpportunities.map((f) => (
                            <li key={f.id}>
                              <span className="mr-1.5 rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-bold text-sky-800 dark:text-sky-200">
                                {f.evidenceStatus === 'verified_observation' ? 'OBSERVED' : 'HYPOTHESIS'}
                              </span>
                              <strong>{f.title}:</strong> {f.detail}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className={`rounded-xl border p-4 ${subCardBg}`}>
                      <h3 className="text-sm font-bold">4. Questions Requiring Merchant Input</h3>
                      <ul className="mt-2.5 list-disc space-y-1.5 pl-4 text-xs">
                        {bi.questionsForMerchant.map((q) => (
                          <li key={q}>{q}</li>
                        ))}
                      </ul>
                    </div>

                    <div className={`rounded-xl border p-4 ${subCardBg}`}>
                      <h3 className="text-sm font-bold">5. Recommended Next Actions</h3>
                      <ul className="mt-2.5 list-disc space-y-1.5 pl-4 text-xs">
                        {bi.recommendedNextActions.map((a) => (
                          <li key={a}>{a}</li>
                        ))}
                      </ul>
                    </div>

                    <div className={`rounded-xl border p-4 ${subCardBg}`}>
                      <h3 className="text-sm font-bold">6 &amp; 7. Conditions for Repeating vs Discontinuing</h3>
                      <p className="mt-2 text-[11px] font-bold uppercase text-emerald-700 dark:text-emerald-300">
                        Repeat if:
                      </p>
                      <ul className="mt-1 list-disc space-y-1 pl-4 text-xs">
                        {bi.conditionsForRepeating.map((c) => (
                          <li key={c}>{c}</li>
                        ))}
                      </ul>
                      <p className="mt-3 text-[11px] font-bold uppercase text-red-700 dark:text-red-300">
                        Modify or Discontinue if:
                      </p>
                      <ul className="mt-1 list-disc space-y-1 pl-4 text-xs">
                        {bi.conditionsForModifyingOrDiscontinuing.map((c) => (
                          <li key={c}>{c}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </section>
              </div>
            )}

            {/* TAB 6: HUMAN-REVIEWED APPROVED REPORTS & PDF EXPORT */}
            {activeTab === 'reports' && (
              <section className={`rounded-2xl border p-5 space-y-4 ${cardBg}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-lg font-bold">Human-Reviewed Campaign Reports &amp; PDF Export</h2>
                    <p className={`text-xs ${mutedText}`}>
                      Approved reports lock their exact financial snapshot so historical results remain reproducible even if later transactions or assumptions change.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleLoadPulseExport}
                    className="rounded-xl border border-[#1F7F60] px-3.5 py-2 text-xs font-bold text-[#1F7F60] dark:text-[#7BE0B8]"
                  >
                    Preview Business Pulse Handoff JSON
                  </button>
                </div>

                {pdfExportError && (
                  <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-4 text-xs text-red-900">
                    <p className="font-bold">{pdfExportError.message}</p>
                    {pdfExportError.guidance && <p className="mt-1">{pdfExportError.guidance}</p>}
                  </div>
                )}

                {reports.length === 0 ? (
                  <p className={`rounded-xl border p-5 text-center text-xs ${subCardBg} ${mutedText}`}>
                    No approved campaign reports available for this filter yet.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {reports.map((rp) => (
                      <div
                        key={rp.id}
                        className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 ${subCardBg}`}
                      >
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <strong className="text-sm">
                              {rp.campaignName} — Version v{rp.versionNumber}
                            </strong>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                                rp.status === 'approved'
                                  ? 'bg-emerald-600/20 text-emerald-800 dark:text-emerald-200'
                                  : rp.status === 'superseded'
                                    ? 'bg-slate-400/20 text-slate-600 dark:text-slate-300'
                                    : 'bg-amber-500/20 text-amber-800 dark:text-amber-200'
                              }`}
                            >
                              {rp.status}
                            </span>
                            {rp.isFictionalTestData && (
                              <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-800 dark:text-amber-200">
                                Fictional Data
                              </span>
                            )}
                          </div>
                          <p className={`mt-1 text-xs ${mutedText}`}>
                            {rp.approvedByName
                              ? `Approved by ${rp.approvedByName}`
                              : `Draft created by ${rp.createdByName}`}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <a
                            href={`/api/bridge/reports/${rp.id}/pdf?format=html`}
                            target="_blank"
                            rel="noreferrer"
                            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-900 hover:bg-slate-100"
                          >
                            Preview HTML
                          </a>
                          <button
                            type="button"
                            onClick={() => handleDownloadPdf(rp.id, rp.campaignName, rp.versionNumber)}
                            className="rounded-lg bg-[#143B2E] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#1C503F]"
                          >
                            Download PDF
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {pulseJsonPreview && (
                  <div className={`rounded-xl border p-4 ${subCardBg}`}>
                    <div className="flex items-center justify-between">
                      <strong className="text-xs">
                        Read-Only Business Pulse / Hunter Structured Handoff JSON
                      </strong>
                      <button
                        type="button"
                        onClick={() => setPulseJsonPreview(null)}
                        className="text-xs underline"
                      >
                        Close
                      </button>
                    </div>
                    <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-slate-950 p-3 text-[11px] text-emerald-200">
                      {pulseJsonPreview}
                    </pre>
                  </div>
                )}
              </section>
            )}

            {/* TAB 7: OWNER-ONLY STAFF MANAGEMENT */}
            {activeTab === 'staff' && canManageStaff && (
              <section className={`rounded-2xl border p-5 space-y-5 ${cardBg}`}>
                <div>
                  <h2 className="text-lg font-bold">Authorized Merchant Staff Management</h2>
                  <p className={`text-xs ${mutedText}`}>
                    Counter Staff can only validate and redeem rewards at /merchant/redeem. They never receive financial reporting or campaign administration access.
                  </p>
                </div>

                <form
                  onSubmit={handleStaffUpsert}
                  className={`grid grid-cols-1 gap-3 rounded-xl border p-4 sm:grid-cols-2 lg:grid-cols-5 ${subCardBg}`}
                >
                  <input
                    required
                    placeholder="Full Name"
                    value={newStaffName}
                    onChange={(e) => setNewStaffName(e.target.value)}
                    className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                  />
                  <input
                    required
                    type="email"
                    placeholder="staff@merchant.example"
                    value={newStaffEmail}
                    onChange={(e) => setNewStaffEmail(e.target.value)}
                    className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                  />
                  <select
                    value={newStaffRole}
                    onChange={(e) =>
                      setNewStaffRole(
                        e.target.value as 'merchant_employee' | 'merchant_manager' | 'merchant_owner'
                      )
                    }
                    className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                  >
                    <option value="merchant_employee">Counter Staff (Redeem Only)</option>
                    <option value="merchant_manager">Merchant Manager (Ops &amp; Reports)</option>
                    <option value="merchant_owner">Merchant Owner (Full Own Access)</option>
                  </select>
                  <select
                    value={newStaffLocId}
                    onChange={(e) => setNewStaffLocId(e.target.value)}
                    disabled={newStaffRole === 'merchant_owner'}
                    className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 disabled:opacity-50"
                  >
                    {(staffData?.locations || []).map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="submit"
                    className="rounded-xl bg-[#143B2E] px-4 py-2 text-xs font-bold text-white hover:bg-[#1C503F]"
                  >
                    Add / Update Staff
                  </button>
                </form>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className={`border-b ${mutedText}`}>
                        <th className="py-2 pr-3">Name &amp; Email</th>
                        <th className="py-2 pr-3">Role</th>
                        <th className="py-2 pr-3">Location Scope</th>
                        <th className="py-2 pr-3">Status</th>
                        <th className="py-2 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(staffData?.staff || []).map((s) => (
                        <tr key={s.id} className="border-b border-slate-200/40">
                          <td className="py-2.5 pr-3">
                            <strong>{s.displayName}</strong>
                            <div className={mutedText}>{s.email}</div>
                          </td>
                          <td className="py-2.5 pr-3 font-mono">{s.role}</td>
                          <td className="py-2.5 pr-3">{s.locationName || 'All Merchant Locations'}</td>
                          <td className="py-2.5 pr-3">
                            {s.isActive ? (
                              <span className="rounded-full bg-emerald-600/20 px-2 py-0.5 font-bold text-emerald-700 dark:text-emerald-300">
                                Active
                              </span>
                            ) : (
                              <span className="rounded-full bg-red-500/20 px-2 py-0.5 font-bold text-red-700 dark:text-red-300">
                                Revoked
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => handleStaffToggleActive(s.id, s.isActive)}
                              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 font-bold text-slate-900 hover:bg-slate-100"
                            >
                              {s.isActive ? 'Revoke' : 'Reactivate'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}

function KpiCard({
  cardBg,
  mutedText,
  label,
  value,
  sub,
  badge,
}: {
  cardBg: string;
  mutedText: string;
  label: string;
  value: string;
  sub: string;
  badge: 'VERIFIED' | 'MODELED' | 'COST';
}) {
  const badgeStyle =
    badge === 'VERIFIED'
      ? 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-300'
      : badge === 'MODELED'
        ? 'bg-amber-500/20 text-amber-800 dark:text-amber-200'
        : 'bg-slate-500/15 text-slate-700 dark:text-slate-300';
  return (
    <article className={`rounded-2xl border p-4 shadow-xs ${cardBg}`}>
      <div className="flex items-center justify-between gap-2">
        <span className={`text-[11px] font-bold uppercase tracking-wide ${mutedText}`}>
          {label}
        </span>
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${badgeStyle}`}>
          {badge}
        </span>
      </div>
      <p className="mt-2 text-2xl font-extrabold tracking-tight">{value}</p>
      <p className={`mt-1 text-xs leading-snug ${mutedText}`}>{sub}</p>
    </article>
  );
}

function LedgerRow({ label, val, bold }: { label: string; val: string; bold?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-2 border-b border-slate-200/40 pb-1.5 last:border-0">
      <dt className={bold ? 'font-bold' : ''}>{label}</dt>
      <dd className={`font-mono ${bold ? 'font-extrabold' : 'font-semibold'}`}>{val}</dd>
    </div>
  );
}
