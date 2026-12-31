'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import BridgeAuthActionButton from '@/components/bridge/BridgeAuthActionButton';
import { resolveLocalDateBoundaryToUtcIso } from '@/lib/bridge/calendar';
import { checkOfferWordingConsistency } from '@/lib/bridge/campaign-config';
import { formatMoneyCents } from '@/lib/bridge/financials';
import type { OperatorInternalEconomicsSummary } from '@/lib/bridge/financials';
import { generateLocalQrDataUrl } from '@/lib/bridge/qr';
import {
  resolveBridgeRuntimeEnvironment,
  type BridgeRuntimeEnvironmentDescriptor,
} from '@/lib/bridge/runtime-environment';

interface Props {
  operator: { displayName: string; email: string };
  runtimeEnvironment?: BridgeRuntimeEnvironmentDescriptor;
  localTestAuthEnabled: boolean;
  currentLocalActorKey: string | null;
  localActorOptions: Array<{ actorKey: string; label: string }>;
}

interface OperatorOverviewData {
  generatedAtIso: string;
  summary: {
    totalMerchants: number;
    activeMerchants: number;
    totalCampaigns: number;
    activeCampaigns: number;
    pausedCampaigns: number;
    draftCampaigns: number;
    completedCampaigns: number;
    totalCommittedExposureCents: number;
    redemptionsNeedingReview: number;
  };
  merchants: Array<{
    id: string;
    slug: string;
    businessName: string;
    industryLabel: string;
    tagline: string;
    primaryColor: string;
    accentColor: string;
    surfaceColor: string;
    status: string;
    internalNotes: string;
    locations: Array<{
      id: string;
      name: string;
      city: string;
      state: string;
      businessTimezone: string;
      isActive: boolean;
    }>;
  }>;
  campaigns: Array<{
    id: string;
    merchantId: string;
    merchantName: string;
    locationId: string;
    locationName: string;
    slug: string;
    name: string;
    description: string;
    businessObjective: string;
    experienceTemplate: string;
    status: string;
    loyaltyMode: string;
    businessTimezone: string;
    startsAtIso: string;
    endsAtIso: string;
    maxPromotionalExposureCents: number;
    committedExposureCents: number;
    existingRewardPolicyOnStop: string;
    internalNotes: string;
    additionalMerchantExpensesCents: number;
    issuedCount: number;
    redeemedCount: number;
    associatedNetPaidCents: number;
    redemptionsNeedingReviewCount: number;
    pulseContext: Record<string, string>;
    internalEconomics: OperatorInternalEconomicsSummary;
  }>;
  redemptionsNeedingReview: Array<{
    id: string;
    merchantName: string;
    campaignName: string;
    manualCode: string;
    rewardTitle: string;
    netPaidCents: number;
    reviewNote: string | null;
    transactionAtIso: string;
  }>;
  staffMemberships: Array<{
    id: string;
    merchantId: string;
    merchantName: string;
    locationName: string | null;
    displayName: string;
    email: string;
    role: string;
    isActive: boolean;
  }>;
  reports: Array<{
    id: string;
    merchantId: string;
    merchantName: string;
    campaignId: string;
    campaignName: string;
    versionNumber: number;
    status: 'draft' | 'approved' | 'superseded';
    isFictionalTestData: boolean;
    approvalKind?: 'human_verified' | 'synthetic_test' | null;
    humanReviewConfirmed?: boolean;
    approvedByName: string | null;
    approvedAtIso: string | null;
    createdAtIso: string;
  }>;
  deliveryLogs: Array<{
    id: string;
    campaignId: string;
    campaignName: string;
    actorName: string;
    activityCategory: string;
    minutesSpent: number;
    note: string;
    loggedAtIso: string;
  }>;
  auditHistory: Array<{
    id: string;
    merchantName: string | null;
    actorName: string | null;
    eventType: string;
    entityType: string;
    entityId: string;
    createdAtIso: string;
  }>;
}

type OperatorTab =
  | 'overview'
  | 'merchants'
  | 'wizard'
  | 'reports'
  | 'economics'
  | 'staff_audit';

const OBJECTIVES = [
  ['increase_slow_period_traffic', 'Increase slow-period traffic'],
  ['encourage_first_time_visits', 'Encourage first-time visits'],
  ['increase_repeat_visits', 'Increase repeat visits'],
  ['increase_avg_transaction', 'Increase average transaction value'],
  ['promote_specific_products', 'Promote specific products or services'],
  ['encourage_loyalty_enrollment', 'Encourage optional loyalty enrollment'],
] as const;

export default function OperatorConsoleClient({
  operator,
  runtimeEnvironment = resolveBridgeRuntimeEnvironment({}),
  localTestAuthEnabled,
  currentLocalActorKey,
  localActorOptions,
}: Props) {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [tab, setTab] = useState<OperatorTab>('overview');
  const [data, setData] = useState<OperatorOverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Create Merchant Form
  const [mName, setMName] = useState('');
  const [mSlug, setMSlug] = useState('');
  const [mIndustry, setMIndustry] = useState('Local Restaurant & Cafe');
  const [mTagline, setMTagline] = useState('');
  const [mLocName, setMLocName] = useState('Main Street Location');
  const [mCity, setMCity] = useState('New Albany');
  const [mState, setMState] = useState('IN');
  const [mTz, setMTz] = useState('America/Kentucky/Louisville');

  // 7-Step Guided Campaign Wizard State
  const [wizardStep, setWizardStep] = useState(1);
  const [wMerchantId, setWMerchantId] = useState('');
  const [wLocationId, setWLocationId] = useState('');
  const [wObjective, setWObjective] = useState<string>('increase_slow_period_traffic');
  const [wTemplate, setWTemplate] = useState<'guaranteed-offer' | 'mystery-lantern'>('guaranteed-offer');
  const [wLoyaltyMode, setWLoyaltyMode] = useState<'none' | 'existing_program' | 'baratrust_assisted'>('baratrust_assisted');
  const [wName, setWName] = useState('Midweek Local Neighbor Offer');
  const [wSlug, setWSlug] = useState('midweek-neighbor-offer');
  const [wDesc, setWDesc] = useState('Four-week midweek campaign to lift quieter weekday hours.');
  const [wHeadline, setWHeadline] = useState('Unlock $6 Off Your Midweek Visit');
  const [wSubheadline, setWSubheadline] = useState('Show this digital pass on Wednesday or Thursday.');
  const [wStartDate, setWStartDate] = useState('2026-06-01');
  const [wEndDate, setWEndDate] = useState('2026-06-29');
  const [wRewardTitle, setWRewardTitle] = useState('$6 Off Any $35+ Purchase');
  const [wRewardIsDiscount, setWRewardIsDiscount] = useState(true);
  const [wRewardDiscountDollars, setWRewardDiscountDollars] = useState('6');
  const [wRewardCogsDollars, setWRewardCogsDollars] = useState('0');
  const [wRewardRetailDollars, setWRewardRetailDollars] = useState('6');
  const [wRewardMinSpendDollars, setWRewardMinSpendDollars] = useState('35');
  const [wRewardMaxInv, setWRewardMaxInv] = useState('60');
  const [wMaxExposureDollars, setWMaxExposureDollars] = useState('400');
  const [wStopPolicy, setWStopPolicy] = useState<'honor_issued_valid' | 'suspend_all_redemptions'>('honor_issued_valid');
  const [wPulseProblem, setWPulseProblem] = useState('Midweek afternoon traffic is 45% lower than weekend volume.');
  const [wPulseHypothesis, setWPulseHypothesis] = useState('A guaranteed $6 off $35+ offer encourages incremental weekday visits.');
  const [wQrPreview, setWQrPreview] = useState<string | null>(null);

  // Report Studio State
  const [repCampaignId, setRepCampaignId] = useState('');
  const [editingReportId, setEditingReportId] = useState<string | null>(null);
  const [repExecNote, setRepExecNote] = useState('');
  const [repRecNote, setRepRecNote] = useState('');
  const [repQuestionsNote, setRepQuestionsNote] = useState('');
  const [confirmedReportId, setConfirmedReportId] = useState<string | null>(null);
  const [pdfExportErr, setPdfExportErr] = useState<{ reportId: string; message: string; guidance?: string } | null>(null);

  // Internal Delivery Time Log Form
  const [logCampaignId, setLogCampaignId] = useState('');
  const [logCategory, setLogCategory] = useState('configuration');
  const [logMinutes, setLogMinutes] = useState('30');
  const [logNote, setLogNote] = useState('');

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/bridge/operator/overview', { cache: 'no-store' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setErrorMsg(err.error || `Overview failed (${res.status}).`);
        return;
      }
      const json = (await res.json()) as OperatorOverviewData;
      setData(json);
      if (json.merchants[0]) {
        setWMerchantId((prev) => {
          if (prev && json.merchants.some((m) => m.id === prev)) return prev;
          setWLocationId(json.merchants[0].locations[0]?.id || '');
          return json.merchants[0].id;
        });
      }
      if (json.campaigns[0]) {
        setRepCampaignId((prev) =>
          prev && json.campaigns.some((c) => c.id === prev) ? prev : json.campaigns[0].id
        );
        setLogCampaignId((prev) =>
          prev && json.campaigns.some((c) => c.id === prev) ? prev : json.campaigns[0].id
        );
      }
    } catch {
      setErrorMsg('Unable to load operator console.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  // Generate Campaign Entry QR preview in Step 6
  useEffect(() => {
    if (wizardStep !== 6 || !data) return;
    const merch = data.merchants.find((m) => m.id === wMerchantId);
    if (!merch) return;
    let cancelled = false;
    const origin =
      typeof window !== 'undefined' ? window.location.origin : 'https://www.baratrust.com';
    const entryUrl = `${origin}/play/${merch.slug}/${wSlug || 'campaign'}`;
    void generateLocalQrDataUrl(entryUrl, { width: 220 })
      .then((url) => {
        if (!cancelled) setWQrPreview(url);
      })
      .catch(() => {
        if (!cancelled) setWQrPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [wizardStep, data, wMerchantId, wSlug]);

  const handleCreateMerchant = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/bridge/operator/merchants', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessName: mName,
          slug: mSlug || mName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
          industryLabel: mIndustry,
          tagline: mTagline,
          initialLocation: {
            name: mLocName,
            city: mCity,
            state: mState,
            businessTimezone: mTz,
          },
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(json.error || 'Could not create merchant.');
        return;
      }
      setNotice(`Merchant "${json.merchant.businessName}" created with initial location.`);
      setMName('');
      setMSlug('');
      setMTagline('');
      await loadOverview();
    } catch {
      setErrorMsg('Connection error while creating merchant.');
    }
  };

  const handleArchiveMerchant = async (merchantId: string, currentStatus: string) => {
    setErrorMsg(null);
    setNotice(null);
    const nextStatus = currentStatus === 'archived' ? 'active' : 'archived';
    try {
      const res = await fetch('/api/bridge/operator/merchants', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ merchantId, status: nextStatus }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(json.error || 'Could not update merchant status.');
        return;
      }
      setNotice(`Merchant status updated to ${nextStatus}.`);
      await loadOverview();
    } catch {
      setErrorMsg('Connection error while updating merchant status.');
    }
  };

  const handleCampaignAction = async (
    campaignId: string,
    action: 'approve_and_activate' | 'pause' | 'resume' | 'emergency_stop' | 'end' | 'archive'
  ) => {
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/bridge/operator/campaigns', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          campaignId,
          action,
          reason:
            action === 'emergency_stop' ? 'Operator emergency stop invoked from console.' : undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(json.error || 'Campaign transition failed.');
        return;
      }
      setNotice(`Campaign action "${action}" applied cleanly.`);
      await loadOverview();
    } catch {
      setErrorMsg('Connection error while updating campaign status.');
    }
  };

  const handleDuplicateCampaign = async (
    sourceCampaignId: string,
    sourceSlug: string,
    sourceName: string
  ) => {
    setErrorMsg(null);
    setNotice(null);
    const suffix = String(Date.now()).slice(-4);
    try {
      const res = await fetch('/api/bridge/operator/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'duplicate',
          sourceCampaignId,
          newSlug: `${sourceSlug}-copy-${suffix}`,
          newName: `${sourceName} (Copy)`,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(json.error || 'Duplicate failed.');
        return;
      }
      setNotice(`Campaign duplicated as draft (${json.campaign.slug}).`);
      await loadOverview();
    } catch {
      setErrorMsg('Connection error while duplicating campaign.');
    }
  };

  const handleCreateGuidedCampaign = async (activateImmediately: boolean) => {
    setErrorMsg(null);
    setNotice(null);
    const parsedDiscount = wRewardIsDiscount ? Number(wRewardDiscountDollars) : 0;
    const parsedCogs = wRewardIsDiscount ? 0 : Number(wRewardCogsDollars);
    const parsedRetail = Number(wRewardRetailDollars);
    const parsedMinSpend = Number(wRewardMinSpendDollars);
    const parsedMaxInv = Number(wRewardMaxInv);
    const parsedMaxExp = Number(wMaxExposureDollars);

    if (
      !Number.isFinite(parsedDiscount) ||
      parsedDiscount < 0 ||
      !Number.isFinite(parsedCogs) ||
      parsedCogs < 0 ||
      !Number.isFinite(parsedRetail) ||
      parsedRetail < 0 ||
      !Number.isFinite(parsedMinSpend) ||
      parsedMinSpend < 0 ||
      !Number.isFinite(parsedMaxInv) ||
      parsedMaxInv < 1 ||
      !Number.isFinite(parsedMaxExp) ||
      parsedMaxExp < 0
    ) {
      setErrorMsg(
        'Please enter valid non-negative numeric values for reward pricing, inventory cap, and exposure limit.'
      );
      return;
    }

    const discountCents = wRewardIsDiscount ? Math.round(parsedDiscount * 100) : 0;
    const cogsCents = wRewardIsDiscount ? 0 : Math.round(parsedCogs * 100);
    const retailCents = Math.round(parsedRetail * 100);
    const minSpendCents = Math.round(parsedMinSpend * 100);
    const maxInv = Math.max(1, Math.round(parsedMaxInv));
    const enteredMaxExpCents = Math.round(parsedMaxExp * 100);
    const unitExposureCents = wRewardIsDiscount ? discountCents : cogsCents;
    const requiredMaxExpCents = unitExposureCents * maxInv;

    if (wRewardIsDiscount && discountCents <= 0) {
      setErrorMsg('Price-discount rewards require a positive bill discount amount.');
      return;
    }

    if (enteredMaxExpCents < requiredMaxExpCents) {
      setErrorMsg(
        `Maximum Promotional Exposure ($${(enteredMaxExpCents / 100).toFixed(2)}) is below the configured reward inventory maximum ($${(requiredMaxExpCents / 100).toFixed(2)} = ${maxInv} × $${(unitExposureCents / 100).toFixed(2)}). Increase the exposure cap or reduce inventory.`
      );
      return;
    }

    const maxExpCents = enteredMaxExpCents;

    const selectedLocation = data?.merchants
      .find((m) => m.id === wMerchantId)
      ?.locations.find((l) => l.id === wLocationId);
    const resolvedTimezone = selectedLocation?.businessTimezone || 'America/Kentucky/Louisville';

    let startsAtIso: string;
    let endsAtIso: string;
    try {
      startsAtIso = resolveLocalDateBoundaryToUtcIso(wStartDate, 'start_of_day', resolvedTimezone);
      endsAtIso = resolveLocalDateBoundaryToUtcIso(wEndDate, 'end_of_day', resolvedTimezone);
    } catch (tzErr) {
      setErrorMsg(
        tzErr instanceof Error
          ? tzErr.message
          : 'Invalid campaign start/end date or business timezone.'
      );
      return;
    }

    try {
      const res = await fetch('/api/bridge/operator/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          merchantId: wMerchantId,
          locationId: wLocationId,
          slug: wSlug.trim().toLowerCase(),
          name: wName.trim(),
          description: wDesc.trim(),
          businessObjective: wObjective,
          experienceTemplate: wTemplate,
          allowRandomizedLive: false,
          loyaltyMode: wLoyaltyMode,
          businessTimezone: resolvedTimezone,
          startsAtIso,
          endsAtIso,
          eligibleWeekdays: [2, 3, 4],
          windowStartMinute: 11 * 60,
          windowEndMinute: 20 * 60,
          headline: wHeadline.trim(),
          subheadline: wSubheadline.trim(),
          ctaLabel: 'Claim My Pass',
          termsSummary: `Minimum $${wRewardMinSpendDollars} pre-discount qualifying purchase.`,
          rewardExpiryDays: 7,
          participationPolicy: 'rolling_24h',
          cooldownSeconds: 86400,
          allowMultipleOutstanding: false,
          campaignIssuanceCap: maxInv,
          maxPromotionalExposureCents: maxExpCents,
          budgetWarningThresholdBps: 8000,
          existingRewardPolicyOnStop: wStopPolicy,
          serviceFeeCents: 49900,
          additionalMerchantExpensesCents: 0,
          defaultIncrementalityBps: 6000,
          defaultMarginBps: 6500,
          pulseContext: {
            originalProblem: wPulseProblem,
            campaignHypothesis: wPulseHypothesis,
          },
          rewards: [
            {
              codePrefix: 'BT',
              title: wRewardTitle.trim(),
              subtitle: wSubheadline.trim(),
              badgeLabel: 'Featured Offer',
              isPriceDiscount: wRewardIsDiscount,
              retailValueCents: retailCents,
              discountCents,
              physicalCogsCents: cogsCents,
              minSpendCents,
              distributionWeight: 100,
              maxInventory: maxInv,
              terms: [
                `Minimum $${wRewardMinSpendDollars} pre-discount purchase required.`,
                'Single-use verified redemption.',
              ],
            },
          ],
          activateImmediately,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(json.error || 'Campaign validation failed.');
        return;
      }
      setNotice(
        `Campaign "${wName}" ${activateImmediately ? 'approved & activated' : 'saved as draft'} (${json.campaign.slug}).`
      );
      setTab('overview');
      setWizardStep(1);
      await loadOverview();
    } catch {
      setErrorMsg('Connection error while creating campaign.');
    }
  };

  const handleGenerateReportDraft = async () => {
    const camp = data?.campaigns.find((c) => c.id === repCampaignId);
    if (!camp) return;
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/bridge/operator/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create_draft',
          merchantId: camp.merchantId,
          campaignId: camp.id,
          operatorCommentary: {
            executiveSummaryNote: repExecNote,
            customRecommendationsNote: repRecNote,
            merchantQuestionsNote: repQuestionsNote,
          },
          isFictionalTestData: runtimeEnvironment.mode !== 'production',
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(json.error || 'Could not create report draft.');
        return;
      }
      setEditingReportId(json.report.id);
      setConfirmedReportId(null);
      setNotice(`Created report draft v${json.report.versionNumber} from live PostgreSQL ledger.`);
      await loadOverview();
    } catch {
      setErrorMsg('Connection error while creating report draft.');
    }
  };

  const handleApproveReport = async (reportId: string) => {
    setErrorMsg(null);
    setNotice(null);
    if (confirmedReportId !== reportId) {
      setErrorMsg(
        'Check the confirmation box for this specific draft report first before approving it.'
      );
      return;
    }
    try {
      const res = await fetch('/api/bridge/operator/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'approve',
          reportId,
          confirmHumanReview: true,
          confirmedReportId: reportId,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(json.error || 'Report approval failed.');
        return;
      }
      const kindLabel =
        json.report?.approvalKind === 'synthetic_test'
          ? 'Synthetic test approval recorded'
          : 'Human-reviewed & approved';
      setNotice(`${kindLabel} for immutable report snapshot v${json.report.versionNumber}.`);
      setEditingReportId(null);
      setConfirmedReportId(null);
      await loadOverview();
    } catch {
      setErrorMsg('Connection error while approving report.');
    }
  };

  const handleExportPdf = async (reportId: string, campaignName: string, versionNumber: number) => {
    setPdfExportErr(null);
    try {
      const res = await fetch(`/api/bridge/reports/${reportId}/pdf?format=pdf`, { cache: 'no-store' });
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/pdf')) {
        const err = await res.json().catch(() => ({}));
        setPdfExportErr({
          reportId,
          message: err.error || `PDF export failed (${res.status}).`,
          guidance: err.guidance || 'Approved snapshot remains intact. Retry PDF export when renderer is available.',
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
      setPdfExportErr({
        reportId,
        message: 'Network interruption while exporting PDF.',
        guidance: 'Approved snapshot remains intact. Please retry PDF export.',
      });
    }
  };

  const handleLogDeliveryTime = async (e: React.FormEvent) => {
    e.preventDefault();
    const camp = data?.campaigns.find((c) => c.id === logCampaignId);
    if (!camp) return;
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/bridge/operator/campaigns', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'log_delivery_time',
          merchantId: camp.merchantId,
          campaignId: camp.id,
          activityCategory: logCategory,
          minutesSpent: Number(logMinutes),
          note: logNote,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(json.error || 'Could not log delivery time.');
        return;
      }
      setNotice('Internal delivery time logged.');
      setLogNote('');
      await loadOverview();
    } catch {
      setErrorMsg('Connection error while logging delivery time.');
    }
  };

  const handleResolveReview = async (transactionId: string) => {
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/bridge/operator/campaigns', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'resolve_review_flag',
          transactionId,
          resolutionNote: `Verified and cleared by ${operator.displayName}.`,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(json.error || 'Could not clear review flag.');
        return;
      }
      setNotice('Flagged redemption cleared.');
      await loadOverview();
    } catch {
      setErrorMsg('Connection error while clearing review flag.');
    }
  };

  const isDark = theme === 'dark';
  const pageBg = isDark ? 'bg-[#0B1310] text-[#EDF3EF]' : 'bg-[#F5F2EB] text-[#10251C]';
  const cardBg = isDark
    ? 'bg-[#13211B] border-[#253B31] text-[#EDF3EF]'
    : 'bg-white border-[#D6DFD9] text-[#10251C]';
  const subBg = isDark ? 'bg-[#0E1914] border-[#22352C]' : 'bg-[#F8FAF8] border-[#DCE5DF]';
  const muted = isDark ? 'text-[#A6BDB1]' : 'text-[#4B6156]';

  const selectedWizardMerchant = data?.merchants.find((m) => m.id === wMerchantId);
  const wordingConsistency = checkOfferWordingConsistency(wHeadline, wRewardTitle);

  return (
    <div className={`min-h-screen w-full overflow-x-hidden ${pageBg}`} data-theme={theme}>
      <div role="banner" className="sticky top-0 z-30 border-b border-[#253B31] bg-[#10251C] text-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="grid h-9 w-9 place-items-center rounded-xl bg-[#7BE0B8] font-bold text-[#0E241B]">
              B
            </span>
            <div>
              <p className="text-[11px] font-bold uppercase tracking-widest text-[#7BE0B8]">
                BaraTrust Internal · Operator Console (Todd &amp; Noelah)
              </p>
              <p className="text-sm font-bold text-white">
                Multi-Merchant Campaign Operations &amp; Report Studio ·{' '}
                <span className="font-normal text-emerald-100/80">{operator.displayName}</span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/merchant/dashboard"
              className="inline-flex min-h-[40px] items-center rounded-lg border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-bold text-white hover:bg-white/20"
            >
              Merchant Dashboard
            </Link>
            <Link
              href="/merchant/redeem"
              className="inline-flex min-h-[40px] items-center rounded-lg border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-bold text-white hover:bg-white/20"
            >
              Counter Redeem
            </Link>
            <button
              type="button"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              className="min-h-[40px] rounded-lg border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20"
            >
              {isDark ? 'Day Mode' : 'Night Mode'}
            </button>
            <BridgeAuthActionButton
              mode="sign_out"
              returnTo="/internal/bridge"
              label="Sign Out"
              busyLabel="Signing Out..."
              isLocalSyntheticSession={localTestAuthEnabled && Boolean(currentLocalActorKey)}
              testId="operator-sign-out-button"
              className="min-h-[40px] rounded-lg border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-bold text-white hover:bg-white/20 disabled:opacity-60"
            />
          </div>
        </div>
      </div>

      <main className="mx-auto max-w-7xl px-4 pb-16 pt-5 sm:px-6 space-y-5">
        {/* Environment-Accurate Operator Banner */}
        <div
          data-testid="bridge-operator-env-banner"
          data-runtime-env={runtimeEnvironment.mode}
          className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-2.5 text-xs ${
            runtimeEnvironment.operatorBannerTone === 'emerald'
              ? isDark
                ? 'border-emerald-400/35 bg-emerald-500/10 text-emerald-200'
                : 'border-emerald-300 bg-emerald-50 text-emerald-950'
              : runtimeEnvironment.operatorBannerTone === 'neutral'
                ? isDark
                  ? 'border-[#253B31] bg-[#13211B] text-[#C8D8CF]'
                  : 'border-[#D6DFD9] bg-white text-[#10251C]'
                : isDark
                  ? 'border-amber-400/35 bg-amber-500/10 text-amber-200'
                  : 'border-amber-300 bg-amber-50 text-amber-950'
          }`}
        >
          <span>
            <strong>{runtimeEnvironment.operatorBannerTitle}</strong>{' '}
            {runtimeEnvironment.operatorBannerBody}
          </span>
          {localTestAuthEnabled && localActorOptions.length > 0 && (
            <label className="flex items-center gap-2 font-semibold">
              <span>Actor:</span>
              <select
                value={currentLocalActorKey || ''}
                onChange={(e) => {
                  document.cookie = `bt_local_staff_actor=${encodeURIComponent(e.target.value)}; path=/; SameSite=Lax`;
                  window.location.reload();
                }}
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

        {errorMsg && (
          <div role="alert" className="rounded-xl border border-red-400 bg-red-50 px-4 py-3 text-sm font-semibold text-red-900">
            {errorMsg}
          </div>
        )}
        {notice && (
          <div role="status" className="rounded-xl border border-emerald-400 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-900">
            {notice}
          </div>
        )}

        {/* Tabs */}
        <div role="tablist" aria-label="Operator console sections" className="flex flex-wrap gap-2">
          {(
            [
              ['overview', 'All Campaigns Overview'],
              ['merchants', 'Merchants & Locations'],
              ['wizard', '7-Step Campaign Wizard'],
              ['reports', 'Report Studio & Approval'],
              ['economics', 'Internal $499 Economics'],
              ['staff_audit', 'Staff, Reviews & Audit'],
            ] as Array<[OperatorTab, string]>
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              data-testid={`operator-tab-${k}`}
              onClick={() => setTab(k)}
              className={`min-h-[40px] rounded-xl px-4 py-2 text-xs font-bold transition ${
                tab === k
                  ? 'bg-[#143B2E] text-white'
                  : isDark
                    ? 'border border-[#253B31] bg-[#13211B] text-[#C8D8CF]'
                    : 'border border-[#D6DFD9] bg-white text-[#10251C]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {loading || !data ? (
          <div className={`rounded-2xl border p-8 text-center text-sm ${cardBg}`}>
            {runtimeEnvironment.operatorLoadingLabel}
          </div>
        ) : (
          <>
            {/* TAB 1: OVERVIEW */}
            {tab === 'overview' && (
              <div className="space-y-5">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className={`rounded-2xl border p-4 ${cardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${muted}`}>Merchants (Active / Total)</p>
                    <p className="mt-1 text-2xl font-extrabold">
                      {data.summary.activeMerchants} / {data.summary.totalMerchants}
                    </p>
                  </div>
                  <div className={`rounded-2xl border p-4 ${cardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${muted}`}>Campaigns (Act / Pau / Drf)</p>
                    <p className="mt-1 text-2xl font-extrabold">
                      {data.summary.activeCampaigns} / {data.summary.pausedCampaigns} / {data.summary.draftCampaigns}
                    </p>
                  </div>
                  <div className={`rounded-2xl border p-4 ${cardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${muted}`}>Total Committed Exposure</p>
                    <p className="mt-1 text-2xl font-extrabold">
                      {formatMoneyCents(data.summary.totalCommittedExposureCents)}
                    </p>
                  </div>
                  <div className={`rounded-2xl border p-4 ${cardBg}`}>
                    <p className={`text-[11px] font-bold uppercase ${muted}`}>Redemptions Needing Review</p>
                    <p className="mt-1 text-2xl font-extrabold">{data.summary.redemptionsNeedingReview}</p>
                  </div>
                </div>

                <section className={`rounded-2xl border p-5 ${cardBg}`}>
                  <h2 className="text-lg font-bold">All Merchant Campaigns</h2>
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className={`border-b ${muted}`}>
                          <th className="py-2 pr-3">Merchant &amp; Campaign</th>
                          <th className="py-2 pr-2">Status</th>
                          <th className="py-2 pr-2 text-right">Iss / Red</th>
                          <th className="py-2 pr-2 text-right">Net-Paid Rev.</th>
                          <th className="py-2 pr-2 text-right">Exposure</th>
                          <th className="py-2 text-right">Controls</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.campaigns.map((c) => (
                          <tr key={c.id} className="border-b border-slate-200/40">
                            <td className="py-2.5 pr-3">
                              <strong>{c.name}</strong>
                              <div className={muted}>
                                {c.merchantName} · {c.locationName} · {c.experienceTemplate}
                              </div>
                            </td>
                            <td className="py-2.5 pr-2 font-mono font-bold uppercase">{c.status}</td>
                            <td className="py-2.5 pr-2 text-right">
                              {c.issuedCount} / {c.redeemedCount}
                            </td>
                            <td className="py-2.5 pr-2 text-right font-semibold">
                              {formatMoneyCents(c.associatedNetPaidCents)}
                            </td>
                            <td className="py-2.5 pr-2 text-right">
                              {formatMoneyCents(c.committedExposureCents)} /{' '}
                              {formatMoneyCents(c.maxPromotionalExposureCents)}
                            </td>
                            <td className="py-2.5 text-right">
                              <div className="flex flex-wrap justify-end gap-1.5">
                                <Link
                                  href={`/merchant/dashboard?merchantId=${c.merchantId}&campaignId=${c.id}`}
                                  className="rounded border border-slate-300 bg-white px-2 py-1 font-bold text-slate-900"
                                >
                                  Dashboard
                                </Link>
                                {c.status === 'draft' && (
                                  <button
                                    type="button"
                                    onClick={() => handleCampaignAction(c.id, 'approve_and_activate')}
                                    className="rounded bg-[#1F7F60] px-2 py-1 font-bold text-white"
                                  >
                                    Approve &amp; Activate
                                  </button>
                                )}
                                {c.status === 'active' && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => handleCampaignAction(c.id, 'pause')}
                                      className="rounded bg-amber-500/20 px-2 py-1 font-bold text-amber-900 dark:text-amber-200"
                                    >
                                      Pause
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleCampaignAction(c.id, 'emergency_stop')}
                                      className="rounded bg-red-600 px-2 py-1 font-bold text-white"
                                    >
                                      Emergency Stop
                                    </button>
                                  </>
                                )}
                                {c.status === 'paused' && (
                                  <button
                                    type="button"
                                    onClick={() => handleCampaignAction(c.id, 'resume')}
                                    className="rounded bg-[#1F7F60] px-2 py-1 font-bold text-white"
                                  >
                                    Resume
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleDuplicateCampaign(c.id, c.slug, c.name)}
                                  className="rounded border border-slate-300 bg-white px-2 py-1 font-semibold text-slate-900"
                                >
                                  Duplicate
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}

            {/* TAB 2: MERCHANTS & LOCATIONS */}
            {tab === 'merchants' && (
              <div className="space-y-5">
                <section className={`rounded-2xl border p-5 ${cardBg}`}>
                  <h2 className="text-lg font-bold">Create New Merchant &amp; Initial Location</h2>
                  <form
                    onSubmit={handleCreateMerchant}
                    className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
                  >
                    <input
                      required
                      placeholder="Business Name (e.g. River City Roasters)"
                      value={mName}
                      onChange={(e) => setMName(e.target.value)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                    <input
                      placeholder="URL Slug (auto if blank)"
                      value={mSlug}
                      onChange={(e) => setMSlug(e.target.value)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                    <input
                      required
                      placeholder="Industry"
                      value={mIndustry}
                      onChange={(e) => setMIndustry(e.target.value)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                    <input
                      placeholder="Tagline"
                      value={mTagline}
                      onChange={(e) => setMTagline(e.target.value)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                    <input
                      required
                      placeholder="Location Name"
                      value={mLocName}
                      onChange={(e) => setMLocName(e.target.value)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                    <input
                      placeholder="City"
                      value={mCity}
                      onChange={(e) => setMCity(e.target.value)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                    <select
                      value={mTz}
                      onChange={(e) => setMTz(e.target.value)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    >
                      <option value="America/Kentucky/Louisville">America/Kentucky/Louisville (ET)</option>
                      <option value="America/Indiana/Indianapolis">America/Indiana/Indianapolis (ET)</option>
                      <option value="America/Chicago">America/Chicago (CT)</option>
                      <option value="America/New_York">America/New_York (ET)</option>
                    </select>
                    <button
                      type="submit"
                      data-testid="operator-create-merchant-btn"
                      className="rounded-xl bg-[#143B2E] px-4 py-2 text-xs font-bold text-white hover:bg-[#1C503F]"
                    >
                      Create Merchant
                    </button>
                  </form>
                </section>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                  {data.merchants.map((m) => (
                    <article key={m.id} className={`rounded-2xl border p-4 space-y-2 ${cardBg}`}>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <h3 className="text-base font-bold">{m.businessName}</h3>
                          <p className={`text-xs ${muted}`}>
                            /{m.slug} · {m.industryLabel || 'Local Business'}
                          </p>
                        </div>
                        <span className="rounded-full bg-emerald-600/15 px-2 py-0.5 text-[10px] font-bold uppercase">
                          {m.status}
                        </span>
                      </div>
                      <div className={`rounded-xl border p-2.5 text-xs ${subBg}`}>
                        <strong>Locations ({m.locations.length}):</strong>
                        <ul className="mt-1 space-y-1">
                          {m.locations.map((l) => (
                            <li key={l.id}>
                              {l.name} ({l.city}
                              {l.state ? `, ${l.state}` : ''}) · {l.businessTimezone}
                            </li>
                          ))}
                        </ul>
                      </div>
                      <div className="flex items-center justify-between pt-1">
                        <Link
                          href={`/merchant/dashboard?merchantId=${m.id}`}
                          className="text-xs font-bold text-[#1F7F60] dark:text-[#7BE0B8] underline"
                        >
                          Open Dashboard →
                        </Link>
                        <button
                          type="button"
                          onClick={() => handleArchiveMerchant(m.id, m.status)}
                          className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-900"
                        >
                          {m.status === 'archived' ? 'Restore' : 'Archive'}
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            )}

            {/* TAB 3: 7-STEP GUIDED CAMPAIGN CREATION WIZARD */}
            {tab === 'wizard' && (
              <section className={`rounded-2xl border p-5 space-y-5 ${cardBg}`}>
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-[#1F7F60] dark:text-[#7BE0B8]">
                    Guided Campaign Configuration · Default $499 Package (4 Weeks · Up to 5 Rewards · 6h Target)
                  </p>
                  <h2 className="mt-1 text-xl font-extrabold">
                    Step {wizardStep} of 7 —{' '}
                    {
                      [
                        'Merchant & Location',
                        'Business Objective',
                        'Experience Template & Loyalty',
                        'Rewards & Eligibility',
                        'Budget & Financial Safeguards',
                        'Distribution & QR Materials',
                        'Preview, Review & Approval',
                      ][wizardStep - 1]
                    }
                  </h2>
                </div>

                {/* Stepper Pills */}
                <div className="flex flex-wrap gap-1.5">
                  {[1, 2, 3, 4, 5, 6, 7].map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setWizardStep(s)}
                      className={`rounded-lg px-3 py-1.5 text-xs font-bold ${
                        wizardStep === s
                          ? 'bg-[#143B2E] text-white'
                          : 'border border-slate-300 bg-white text-slate-800'
                      }`}
                    >
                      Step {s}
                    </button>
                  ))}
                </div>

                {wizardStep === 1 && (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Merchant</span>
                      <select
                        value={wMerchantId}
                        onChange={(e) => {
                          setWMerchantId(e.target.value);
                          const m = data.merchants.find((x) => x.id === e.target.value);
                          setWLocationId(m?.locations[0]?.id || '');
                        }}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      >
                        {data.merchants.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.businessName}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Physical Location</span>
                      <select
                        value={wLocationId}
                        onChange={(e) => setWLocationId(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      >
                        {(selectedWizardMerchant?.locations || []).map((l) => (
                          <option key={l.id} value={l.id}>
                            {l.name} ({l.businessTimezone})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Campaign Name</span>
                      <input
                        value={wName}
                        onChange={(e) => setWName(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Campaign URL Slug</span>
                      <input
                        value={wSlug}
                        onChange={(e) => setWSlug(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                  </div>
                )}

                {wizardStep === 2 && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                      {OBJECTIVES.map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() => setWObjective(val)}
                          className={`rounded-xl border p-3.5 text-left text-xs font-bold ${
                            wObjective === val
                              ? 'border-[#1F7F60] bg-emerald-600/10 text-[#10251C] dark:text-white'
                              : subBg
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Business Pulse Original Problem</span>
                      <input
                        value={wPulseProblem}
                        onChange={(e) => setWPulseProblem(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Campaign Hypothesis</span>
                      <input
                        value={wPulseHypothesis}
                        onChange={(e) => setWPulseHypothesis(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                  </div>
                )}

                {wizardStep === 3 && (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Experience Template</span>
                      <select
                        value={wTemplate}
                        onChange={(e) =>
                          setWTemplate(e.target.value as 'guaranteed-offer' | 'mystery-lantern')
                        }
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      >
                        <option value="guaranteed-offer">Guaranteed Digital Offer (Preferred Pilot Format)</option>
                        <option value="mystery-lantern">Mystery Lantern (Interactive Reveal)</option>
                      </select>
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Optional Loyalty Configuration</span>
                      <select
                        value={wLoyaltyMode}
                        onChange={(e) =>
                          setWLoyaltyMode(
                            e.target.value as 'none' | 'existing_program' | 'baratrust_assisted'
                          )
                        }
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      >
                        <option value="baratrust_assisted">Mode B — BaraTrust-Assisted Optional Loyalty</option>
                        <option value="existing_program">Mode A — Existing Merchant Loyalty Program</option>
                        <option value="none">Mode C — No Loyalty Program</option>
                      </select>
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Customer Headline</span>
                      <input
                        value={wHeadline}
                        onChange={(e) => setWHeadline(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Customer Subheadline</span>
                      <input
                        value={wSubheadline}
                        onChange={(e) => setWSubheadline(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                  </div>
                )}

                {wizardStep === 4 && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Reward Title</span>
                      <input
                        value={wRewardTitle}
                        onChange={(e) => setWRewardTitle(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Reward Type</span>
                      <select
                        value={wRewardIsDiscount ? 'discount' : 'physical'}
                        onChange={(e) => {
                          const isDiscount = e.target.value === 'discount';
                          setWRewardIsDiscount(isDiscount);
                          if (isDiscount) {
                            setWRewardCogsDollars('0');
                          } else {
                            setWRewardDiscountDollars('0');
                          }
                        }}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      >
                        <option value="discount">Bill Discount (Physical COGS = $0)</option>
                        <option value="physical">Complimentary Physical Item</option>
                      </select>
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Customer Retail Value ($)</span>
                      <input
                        type="number"
                        value={wRewardRetailDollars}
                        onChange={(e) => setWRewardRetailDollars(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    {wRewardIsDiscount ? (
                      <label className="block text-xs font-semibold">
                        <span className={muted}>Bill Discount ($)</span>
                        <input
                          type="number"
                          value={wRewardDiscountDollars}
                          onChange={(e) => setWRewardDiscountDollars(e.target.value)}
                          className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                        />
                      </label>
                    ) : (
                      <label className="block text-xs font-semibold">
                        <span className={muted}>Merchant Fulfillment COGS ($)</span>
                        <input
                          type="number"
                          step="0.25"
                          value={wRewardCogsDollars}
                          onChange={(e) => setWRewardCogsDollars(e.target.value)}
                          className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                        />
                      </label>
                    )}
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Minimum Qualifying Purchase ($)</span>
                      <input
                        type="number"
                        value={wRewardMinSpendDollars}
                        onChange={(e) => setWRewardMinSpendDollars(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Inventory Cap (Max Issuances)</span>
                      <input
                        type="number"
                        value={wRewardMaxInv}
                        onChange={(e) => setWRewardMaxInv(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                  </div>
                )}

                {wizardStep === 5 && (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Start Date</span>
                      <input
                        type="date"
                        value={wStartDate}
                        onChange={(e) => setWStartDate(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>End Date (Default 4 Weeks)</span>
                      <input
                        type="date"
                        value={wEndDate}
                        onChange={(e) => setWEndDate(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Maximum Promotional Exposure Hard Limit ($)</span>
                      <input
                        type="number"
                        value={wMaxExposureDollars}
                        onChange={(e) => setWMaxExposureDollars(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Stop Policy for Previously Issued Valid Rewards</span>
                      <select
                        value={wStopPolicy}
                        onChange={(e) =>
                          setWStopPolicy(
                            e.target.value as 'honor_issued_valid' | 'suspend_all_redemptions'
                          )
                        }
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      >
                        <option value="honor_issued_valid">
                          Honor previously issued valid rewards until expiration (Recommended)
                        </option>
                        <option value="suspend_all_redemptions">
                          Suspend all redemptions immediately on emergency stop
                        </option>
                      </select>
                    </label>
                  </div>
                )}

                {wizardStep === 6 && (
                  <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
                    {wQrPreview && (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src={wQrPreview}
                        alt="Campaign entry QR preview"
                        width={180}
                        height={180}
                        className="rounded-xl border border-slate-300 bg-white p-2"
                      />
                    )}
                    <div className="space-y-2 text-xs">
                      <p className="font-bold text-sm">Distribution &amp; QR Campaign Entry Asset</p>
                      <p className={muted}>
                        Target URL:{' '}
                        <code>
                          /play/{selectedWizardMerchant?.slug || 'merchant'}/{wSlug}
                        </code>
                      </p>
                      <ul className="list-disc pl-4 space-y-1">
                        <li>Print on table tents, counter cards, or receipts with quiet-zone padding.</li>
                        <li>Share direct link on social posts and merchant email newsletter.</li>
                        <li>Issued rewards snapshot their immutable terms at issuance time.</li>
                      </ul>
                    </div>
                  </div>
                )}

                {wizardStep === 7 && (
                  <div className="space-y-4">
                    <div className={`rounded-xl border p-4 text-xs space-y-1.5 ${subBg}`}>
                      <p>
                        <strong>Merchant:</strong> {selectedWizardMerchant?.businessName}
                      </p>
                      <p>
                        <strong>Campaign:</strong> {wName} (<code>/{wSlug}</code>) · Template:{' '}
                        {wTemplate} · Loyalty: {wLoyaltyMode}
                      </p>
                      <p>
                        <strong>Reward:</strong> {wRewardTitle} · Cap: {wRewardMaxInv} · Min Spend: $
                        {wRewardMinSpendDollars}
                      </p>
                      <p>
                        <strong>Dates:</strong> {wStartDate} to {wEndDate} · Max Exposure: $
                        {wMaxExposureDollars}
                      </p>
                    </div>

                    <div
                      data-testid="wizard-wording-comparison"
                      className={`rounded-xl border p-4 text-xs space-y-2 ${
                        wordingConsistency.consistent
                          ? subBg
                          : 'border-amber-400 bg-amber-50 text-amber-950'
                      }`}
                    >
                      <p className="font-bold">Customer-Facing Offer Wording Consistency Check</p>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div className="rounded-lg border border-slate-200 bg-white p-2.5 text-slate-900">
                          <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-500">
                            Customer Page Headline
                          </span>
                          <span className="mt-0.5 block font-semibold">{wHeadline || '—'}</span>
                        </div>
                        <div className="rounded-lg border border-slate-200 bg-white p-2.5 text-slate-900">
                          <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-500">
                            Reward Card Title
                          </span>
                          <span className="mt-0.5 block font-semibold">{wRewardTitle || '—'}</span>
                        </div>
                      </div>
                      {!wordingConsistency.consistent && wordingConsistency.warningMessage ? (
                        <p
                          role="alert"
                          data-testid="wizard-wording-mismatch-warning"
                          className="font-semibold text-amber-900"
                        >
                          {wordingConsistency.warningMessage}
                        </p>
                      ) : (
                        <p className="text-emerald-700 dark:text-emerald-300 font-semibold">
                          Headline and reward card wording are aligned.
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-3">
                      <button
                        type="button"
                        data-testid="wizard-save-draft-btn"
                        onClick={() => handleCreateGuidedCampaign(false)}
                        className="rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-xs font-bold text-slate-900 hover:bg-slate-100"
                      >
                        Save as Draft
                      </button>
                      <button
                        type="button"
                        data-testid="wizard-approve-activate-btn"
                        onClick={() => handleCreateGuidedCampaign(true)}
                        className="rounded-xl bg-[#143B2E] px-5 py-2.5 text-xs font-bold text-white hover:bg-[#1C503F]"
                      >
                        Approve &amp; Activate Campaign
                      </button>
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between border-t border-slate-200/60 pt-4">
                  <button
                    type="button"
                    disabled={wizardStep === 1}
                    onClick={() => setWizardStep((s) => Math.max(1, s - 1))}
                    className="rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-bold text-slate-900 disabled:opacity-40"
                  >
                    ← Previous Step
                  </button>
                  <button
                    type="button"
                    disabled={wizardStep === 7}
                    onClick={() => setWizardStep((s) => Math.min(7, s + 1))}
                    className="rounded-lg bg-[#143B2E] px-3.5 py-1.5 text-xs font-bold text-white disabled:opacity-40"
                  >
                    Next Step →
                  </button>
                </div>
              </section>
            )}

            {/* TAB 4: HUMAN-REVIEWED REPORTS STUDIO */}
            {tab === 'reports' && (
              <div className="space-y-5">
                <section className={`rounded-2xl border p-5 space-y-4 ${cardBg}`}>
                  <div>
                    <h2 className="text-lg font-bold">Human-Reviewed Merchant Report Studio</h2>
                    <p className={`text-xs ${muted}`}>
                      Generate a draft snapshot from live PostgreSQL records, add Todd &amp; Noelah&apos;s commentary, and approve an immutable versioned report for PDF download.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Campaign</span>
                      <select
                        value={repCampaignId}
                        onChange={(e) => setRepCampaignId(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      >
                        {data.campaigns.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.merchantName} — {c.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Executive Summary Operator Note</span>
                      <input
                        placeholder="Key plain-English takeaway for the business owner…"
                        value={repExecNote}
                        onChange={(e) => setRepExecNote(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Custom Recommendations Note</span>
                      <input
                        placeholder="Optional operator adjustments or next-run conditions…"
                        value={repRecNote}
                        onChange={(e) => setRepRecNote(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <label className="block text-xs font-semibold">
                      <span className={muted}>Additional Merchant Questions</span>
                      <input
                        placeholder="Questions to discuss on the review call…"
                        value={repQuestionsNote}
                        onChange={(e) => setRepQuestionsNote(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                      />
                    </label>
                    <div
                      data-testid="operator-reviewer-attribution-notice"
                      className={`rounded-xl border p-3.5 text-xs sm:col-span-2 ${subBg}`}
                    >
                      <p className="font-bold">
                        Authenticated Reviewer Attribution: {operator.displayName} ({operator.email})
                      </p>
                      <p className={`mt-1 ${muted}`}>
                        {runtimeEnvironment.mode === 'production'
                          ? 'Real merchant reports lock reviewer attribution to your signed-in operator account and require explicit per-report confirmation on the exact draft before approval.'
                          : 'Non-production environment: newly created snapshots are marked as synthetic test data and labeled "Synthetic Test Approval — Non-Commercial QA" rather than a paying-merchant human sign-off.'}
                      </p>
                      {editingReportId && (
                        <label className="mt-2.5 flex items-start gap-2 font-semibold cursor-pointer">
                          <input
                            type="checkbox"
                            data-testid="operator-confirm-human-review-checkbox"
                            checked={confirmedReportId === editingReportId}
                            onChange={(e) =>
                              setConfirmedReportId(e.target.checked ? editingReportId : null)
                            }
                            className="mt-0.5 h-4 w-4 rounded border-slate-300"
                          />
                          <span>
                            I have personally reviewed the latest draft snapshot (ID{' '}
                            <code>{editingReportId.slice(0, 8)}</code>) and confirm intentional
                            approval of this specific report only.
                          </span>
                        </label>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      data-testid="operator-create-report-draft-btn"
                      onClick={handleGenerateReportDraft}
                      className="rounded-xl bg-[#143B2E] px-4 py-2 text-xs font-bold text-white hover:bg-[#1C503F]"
                    >
                      Generate Draft Snapshot
                    </button>
                    {editingReportId && (
                      <button
                        type="button"
                        data-testid="operator-approve-latest-draft-btn"
                        disabled={confirmedReportId !== editingReportId}
                        onClick={() => handleApproveReport(editingReportId)}
                        className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Approve Latest Draft Now
                      </button>
                    )}
                  </div>
                </section>

                <section className={`rounded-2xl border p-5 ${cardBg}`}>
                  <h3 className="text-base font-bold">Report Version History</h3>
                  {pdfExportErr && (
                    <div role="alert" className="mt-3 rounded-xl border border-red-300 bg-red-50 p-3.5 text-xs text-red-900">
                      <p className="font-bold">{pdfExportErr.message}</p>
                      {pdfExportErr.guidance && <p className="mt-1">{pdfExportErr.guidance}</p>}
                    </div>
                  )}
                  <div className="mt-3 space-y-2.5">
                    {data.reports.map((rp) => {
                      const isSyntheticApproved =
                        rp.status === 'approved' &&
                        (rp.isFictionalTestData || rp.approvalKind === 'synthetic_test');
                      const isThisDraftConfirmed = confirmedReportId === rp.id;
                      return (
                        <div
                          key={rp.id}
                          className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3.5 text-xs ${subBg}`}
                        >
                          <div className="space-y-1">
                            <div>
                              <strong>
                                {rp.merchantName} · {rp.campaignName} (v{rp.versionNumber})
                              </strong>
                              <span
                                className={`ml-2 rounded-full px-2 py-0.5 font-bold uppercase ${
                                  isSyntheticApproved
                                    ? 'bg-amber-500/20 text-amber-800 dark:text-amber-200'
                                    : 'bg-emerald-600/15'
                                }`}
                              >
                                {isSyntheticApproved
                                  ? 'SYNTHETIC TEST APPROVAL'
                                  : rp.status === 'approved'
                                    ? 'HUMAN-REVIEWED & APPROVED'
                                    : rp.status}
                              </span>
                            </div>
                            <p className={muted}>
                              {rp.approvedByName
                                ? isSyntheticApproved
                                  ? `Synthetic test approval by ${rp.approvedByName}`
                                  : `Human-reviewed & approved by ${rp.approvedByName}`
                                : 'Unapproved Draft — Per-report confirmation required to approve'}
                            </p>
                            {rp.status === 'draft' && (
                              <label className="flex items-center gap-2 pt-1 font-semibold cursor-pointer">
                                <input
                                  type="checkbox"
                                  data-testid={`confirm-report-checkbox-${rp.id}`}
                                  checked={isThisDraftConfirmed}
                                  onChange={(e) =>
                                    setConfirmedReportId(e.target.checked ? rp.id : null)
                                  }
                                  className="h-3.5 w-3.5 rounded border-slate-300"
                                />
                                <span>
                                  Confirm review of v{rp.versionNumber} ({rp.campaignName})
                                </span>
                              </label>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {rp.status === 'draft' && (
                              <button
                                type="button"
                                data-testid={`approve-report-${rp.id}`}
                                disabled={!isThisDraftConfirmed}
                                onClick={() => handleApproveReport(rp.id)}
                                className="rounded-lg bg-emerald-600 px-3 py-1.5 font-bold text-white disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                Approve Snapshot
                              </button>
                            )}
                            <a
                              href={`/api/bridge/reports/${rp.id}/pdf?format=html`}
                              target="_blank"
                              rel="noreferrer"
                              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-bold text-slate-900"
                            >
                              HTML Preview
                            </a>
                            <button
                              type="button"
                              onClick={() => handleExportPdf(rp.id, rp.campaignName, rp.versionNumber)}
                              className="rounded-lg bg-[#143B2E] px-3 py-1.5 font-bold text-white"
                            >
                              Export PDF
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              </div>
            )}

            {/* TAB 5: INTERNAL $499 ECONOMICS & DELIVERY TIME (STRICTLY BARATRUST ONLY) */}
            {tab === 'economics' && (
              <div className="space-y-5">
                <section className={`rounded-2xl border p-5 space-y-4 ${cardBg}`}>
                  <div>
                    <p className="text-xs font-bold uppercase tracking-wider text-amber-600 dark:text-amber-300">
                      Internal BaraTrust Operations Only — Never Exposed to Merchants
                    </p>
                    <h2 className="mt-1 text-lg font-bold">
                      $499 Package Delivery Time &amp; Internal Profitability Tracking
                    </h2>
                  </div>

                  <form
                    onSubmit={handleLogDeliveryTime}
                    className={`grid grid-cols-1 gap-3 rounded-xl border p-4 sm:grid-cols-2 lg:grid-cols-5 ${subBg}`}
                  >
                    <select
                      value={logCampaignId}
                      onChange={(e) => setLogCampaignId(e.target.value)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    >
                      {data.campaigns.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.merchantName} — {c.name}
                        </option>
                      ))}
                    </select>
                    <select
                      value={logCategory}
                      onChange={(e) => setLogCategory(e.target.value)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    >
                      <option value="onboarding">Onboarding</option>
                      <option value="configuration">Configuration</option>
                      <option value="design_preview">Design &amp; Preview</option>
                      <option value="qa_launch">QA &amp; Launch</option>
                      <option value="support">Merchant Support</option>
                      <option value="reporting">Reporting &amp; Review</option>
                    </select>
                    <input
                      type="number"
                      min={1}
                      max={1440}
                      value={logMinutes}
                      onChange={(e) => setLogMinutes(e.target.value)}
                      placeholder="Minutes"
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                    <input
                      placeholder="Activity note"
                      value={logNote}
                      onChange={(e) => setLogNote(e.target.value)}
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                    <button
                      type="submit"
                      className="rounded-xl bg-[#143B2E] px-4 py-2 text-xs font-bold text-white"
                    >
                      Log Delivery Minutes
                    </button>
                  </form>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className={`border-b ${muted}`}>
                          <th className="py-2 pr-3">Campaign</th>
                          <th className="py-2 pr-2 text-right">Fee Rev.</th>
                          <th className="py-2 pr-2 text-right">Proc + Infra</th>
                          <th className="py-2 pr-2 text-right">Net Pre-Labor</th>
                          <th className="py-2 pr-2 text-right">Hours / Target</th>
                          <th className="py-2 pr-2 text-right">Eff. $/hr</th>
                          <th className="py-2 text-right">Est. Contrib.</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.campaigns.map((c) => {
                          const e = c.internalEconomics;
                          return (
                            <tr key={c.id} className="border-b border-slate-200/40">
                              <td className="py-2.5 pr-3">
                                <strong>{c.name}</strong>
                                <div className={muted}>{c.merchantName}</div>
                              </td>
                              <td className="py-2.5 pr-2 text-right">{formatMoneyCents(e.campaignRevenueCents)}</td>
                              <td className="py-2.5 pr-2 text-right">
                                {formatMoneyCents(e.estimatedPaymentProcessingCents + e.allocatedInfraCents)}
                              </td>
                              <td className="py-2.5 pr-2 text-right font-semibold">
                                {formatMoneyCents(e.netRevenueBeforeLaborCents)}
                              </td>
                              <td className="py-2.5 pr-2 text-right">
                                {e.actualHoursLogged}h / {e.targetDeliveryHours}h
                              </td>
                              <td className="py-2.5 pr-2 text-right font-bold">
                                {formatMoneyCents(e.effectiveHourlyRealizationCents)}
                              </td>
                              <td className="py-2.5 text-right font-bold">
                                {formatMoneyCents(e.estimatedContributionAfterLaborCents)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}

            {/* TAB 6: STAFF ACCESS, REDEMPTIONS NEEDING REVIEW & AUDIT HISTORY */}
            {tab === 'staff_audit' && (
              <div className="space-y-5">
                <section className={`rounded-2xl border p-5 ${cardBg}`}>
                  <h2 className="text-lg font-bold">Redemptions Flagged for Review</h2>
                  {data.redemptionsNeedingReview.length === 0 ? (
                    <p className={`mt-3 text-xs ${muted}`}>No redemptions currently require operator review.</p>
                  ) : (
                    <div className="mt-3 space-y-2">
                      {data.redemptionsNeedingReview.map((r) => (
                        <div
                          key={r.id}
                          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3 text-xs ${subBg}`}
                        >
                          <div>
                            <strong>
                              {r.merchantName} · {r.campaignName} ({r.manualCode})
                            </strong>
                            <p className={muted}>
                              {r.rewardTitle} · Net Paid {formatMoneyCents(r.netPaidCents)} ·{' '}
                              {r.reviewNote || 'Flagged'}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleResolveReview(r.id)}
                            className="rounded-lg bg-[#143B2E] px-3 py-1.5 font-bold text-white"
                          >
                            Mark Reviewed
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section className={`rounded-2xl border p-5 ${cardBg}`}>
                  <h2 className="text-lg font-bold">Append-Only Audit Trail (Latest 50 Events)</h2>
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className={`border-b ${muted}`}>
                          <th className="py-2 pr-3">Timestamp</th>
                          <th className="py-2 pr-3">Event</th>
                          <th className="py-2 pr-3">Merchant</th>
                          <th className="py-2">Actor</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.auditHistory.map((a) => (
                          <tr key={a.id} className="border-b border-slate-200/40">
                            <td className="py-2 pr-3 font-mono">{a.createdAtIso.slice(0, 19).replace('T', ' ')}</td>
                            <td className="py-2 pr-3 font-semibold">{a.eventType}</td>
                            <td className="py-2 pr-3">{a.merchantName || 'Platform'}</td>
                            <td className="py-2">{a.actorName || 'System'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
