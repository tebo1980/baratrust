"use client";

import Link from "next/link";
import { useState, useEffect, useCallback } from "react";
import { BookingLink, PulseCheckoutLink } from "@/components/ContactLinks";
import { trackPublicConversionEvent } from "@/lib/analytics";
import { decodeHtmlEntities, classifyProfileSummaryText } from "@/lib/scanner/parser";
import {
  partitionFunnelFindings,
  buildFunnelScoreSummary,
  resolvePublicFindingBadge,
  resolveFunnelSnapshotHeader,
  type PreferredFollowUpMethod,
} from "@/lib/reality-check/funnel";

export interface PublicFinding {
  category: string;
  checkKey: string;
  title: string;
  state: "PASS" | "FAIL" | "UNKNOWN";
  scoreContribution: number;
  maxPoints: number;
  supportingDetail: string;
  observedValue?: any;
  evidenceSource?: string | null;
}

export interface ScanSnapshot {
  shareToken: string;
  website: string;
  normalizedUrl: string;
  businessName: string | null;
  cityState: string | null;
  sourceType?: "standalone_website" | "hosted_profile";
  platformKey?: string | null;
  platformLabel?: string | null;
  status: string;
  scanStatus: "completed" | "failed" | "blocked" | "timeout";
  scanFailureReason: string | null;
  overallScore: number | null;
  overallCoverage: number;
  confidence: "HIGH" | "MEDIUM" | "LOW" | "INSUFFICIENT";
  scoreBreakdown: {
    digitalPresence: number | null;
    customerJourney: number | null;
    trustReputation: number | null;
    localDiscovery: number | null;
    opportunityCapture: number | null;
    sourceType?: "standalone_website" | "hosted_profile";
    platformKey?: string | null;
    platformLabel?: string | null;
    coverage?: {
      overall: number;
      confidence: "HIGH" | "MEDIUM" | "LOW" | "INSUFFICIENT";
      digitalPresence: number;
      customerJourney: number;
      trustReputation: number;
      localDiscovery: number;
      opportunityCapture: number;
    };
    browserEvidence?: {
      status?: string;
    } | null;
  } | null;
  findingsCount: number;
  findings: PublicFinding[];
  scannedAt?: string | null;
  restoredFromSavedScan?: boolean;
  humanReviewRequested: boolean;
  questionnaireCompleted?: boolean;
}

const HONEYPOT_STYLE: React.CSSProperties = {
  position: "absolute",
  left: "-9999px",
  width: "1px",
  height: "1px",
  opacity: 0,
  pointerEvents: "none",
};

export default function RealityCheckFunnel({
  variant = "embedded",
}: {
  variant?: "embedded" | "standalone";
}) {
  const analyticsSurface = variant === "standalone" ? "reality_check_page" : "intake_section";

  const [urlInput, setUrlInput] = useState("");
  const [scanHoneypot, setScanHoneypot] = useState("");
  const [scanning, setScanning] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [scanError, setScanError] = useState("");
  const [snapshot, setSnapshot] = useState<ScanSnapshot | null>(null);
  const [showAllFindings, setShowAllFindings] = useState(false);

  // Step 3: Optional "Discuss My Results" follow-up state
  const [emailInput, setEmailInput] = useState("");
  const [businessNameInput, setBusinessNameInput] = useState("");
  const [ownerNameInput, setOwnerNameInput] = useState("");
  const [phoneInput, setPhoneInput] = useState("");
  const [preferredMethod, setPreferredMethod] = useState<PreferredFollowUpMethod>("EMAIL");
  const [followUpNote, setFollowUpNote] = useState("");
  const [followUpHoneypot, setFollowUpHoneypot] = useState("");
  const [submittingEmail, setSubmittingEmail] = useState(false);
  const [emailError, setEmailError] = useState("");
  const [humanReviewRequested, setHumanReviewRequested] = useState(false);
  const [skippedQuestionnaire, setSkippedQuestionnaire] = useState(false);

  const loadSnapshotByToken = useCallback(async (token: string) => {
    if (!token || token.length < 16) return;
    setRestoring(true);
    setScanError("");
    try {
      const res = await fetch(`/api/reality-check?shareToken=${encodeURIComponent(token)}`, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.success && data.shareToken) {
        setSnapshot({
          shareToken: data.shareToken,
          website: data.website,
          normalizedUrl: data.normalizedUrl || data.website,
          businessName: data.businessName ? decodeHtmlEntities(data.businessName) : null,
          cityState: data.cityState ? decodeHtmlEntities(data.cityState) : null,
          sourceType: data.sourceType || data.scoreBreakdown?.sourceType || "standalone_website",
          platformKey: data.platformKey ?? data.scoreBreakdown?.platformKey ?? null,
          platformLabel: data.platformLabel ?? data.scoreBreakdown?.platformLabel ?? null,
          status: data.status,
          scanStatus: data.scanStatus,
          scanFailureReason: data.scanFailureReason || null,
          overallScore: data.overallScore,
          overallCoverage: data.overallCoverage ?? 0,
          confidence: data.confidence || "INSUFFICIENT",
          scoreBreakdown: data.scoreBreakdown || null,
          findingsCount: data.findingsCount || 0,
          findings: data.findings || [],
          scannedAt: data.scannedAt || null,
          restoredFromSavedScan: data.restoredFromSavedScan ?? true,
          humanReviewRequested: Boolean(data.humanReviewRequested),
          questionnaireCompleted: Boolean(data.questionnaireCompleted),
        });
        setHumanReviewRequested(Boolean(data.humanReviewRequested));
        setBusinessNameInput(data.businessName ? decodeHtmlEntities(data.businessName) : "");
      }
    } catch {
      // Ignore background restore errors and fall back to fresh URL entry
    } finally {
      setRestoring(false);
    }
  }, []);

  // Restore scan state on initial mount or browser back/forward navigation
  useEffect(() => {
    if (typeof window === "undefined") return;

    const getTokenFromLocation = () => {
      try {
        const params = new URLSearchParams(window.location.search);
        return params.get("scan") || sessionStorage.getItem("baratrust_last_scan_token") || "";
      } catch {
        return "";
      }
    };

    const initialToken = getTokenFromLocation();
    if (initialToken) {
      loadSnapshotByToken(initialToken);
    }

    const handlePopState = () => {
      const params = new URLSearchParams(window.location.search);
      const popToken = params.get("scan");
      if (popToken) {
        loadSnapshotByToken(popToken);
      } else {
        setSnapshot(null);
        setHumanReviewRequested(false);
      }
    };

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [loadSnapshotByToken]);

  const handleScanSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (scanning) return;

    const trimmedUrl = urlInput.trim();
    if (!trimmedUrl) {
      setScanError("Please enter your website or business page link.");
      return;
    }

    setScanning(true);
    setScanError("");
    setShowAllFindings(false);

    trackPublicConversionEvent("reality_check_started", analyticsSurface);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 29000);

    try {
      const res = await fetch("/api/reality-check", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          website: trimmedUrl,
          websiteConfirm: scanHoneypot || undefined,
        }),
        signal: controller.signal,
      });

      const data = await res.json();

      if (!res.ok || !data.success) {
        throw new Error(
          data.error || "Could not scan that link. Please check the URL and try again."
        );
      }

      const nextSnapshot: ScanSnapshot = {
        shareToken: data.shareToken,
        website: data.website || trimmedUrl,
        normalizedUrl: data.normalizedUrl || trimmedUrl,
        businessName: data.businessName ? decodeHtmlEntities(data.businessName) : null,
        cityState: data.cityState ? decodeHtmlEntities(data.cityState) : null,
        sourceType: data.sourceType || data.scoreBreakdown?.sourceType || "standalone_website",
        platformKey: data.platformKey ?? data.scoreBreakdown?.platformKey ?? null,
        platformLabel: data.platformLabel ?? data.scoreBreakdown?.platformLabel ?? null,
        status: data.status,
        scanStatus: data.scanStatus,
        scanFailureReason: data.scanFailureReason || null,
        overallScore: data.overallScore,
        overallCoverage: data.overallCoverage ?? 0,
        confidence: data.confidence || "INSUFFICIENT",
        scoreBreakdown: data.scoreBreakdown || null,
        findingsCount: data.findingsCount || 0,
        findings: data.findings || [],
        scannedAt: data.scannedAt || null,
        restoredFromSavedScan: false,
        humanReviewRequested: Boolean(data.humanReviewRequested),
      };

      setSnapshot(nextSnapshot);
      setHumanReviewRequested(Boolean(data.humanReviewRequested));
      setBusinessNameInput(data.businessName ? decodeHtmlEntities(data.businessName) : "");

      trackPublicConversionEvent("reality_check_completed", analyticsSurface);

      // Update URL query param so refresh & back/forward preserve state without re-submitting
      try {
        const url = new URL(window.location.href);
        url.searchParams.set("scan", data.shareToken);
        window.history.pushState({ shareToken: data.shareToken }, "", url.toString());
        sessionStorage.setItem("baratrust_last_scan_token", data.shareToken);
      } catch {}
    } catch (err: any) {
      if (err.name === "AbortError") {
        setScanError(
          "That scan took longer than expected. Please try again or paste your main website address."
        );
      } else {
        setScanError(
          err.message || "We couldn’t run the scan right now. Please check the link and try again."
        );
      }
    } finally {
      clearTimeout(timeout);
      setScanning(false);
    }
  };

  const handleDiscussResultsSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!snapshot || submittingEmail) return;

    const cleanEmail = emailInput.trim();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      setEmailError("Please enter a valid email address so we can send your snapshot link and follow up.");
      return;
    }

    setSubmittingEmail(true);
    setEmailError("");

    try {
      const res = await fetch("/api/reality-check", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          shareToken: snapshot.shareToken,
          email: cleanEmail,
          businessName: businessNameInput.trim() || snapshot.businessName || null,
          ownerName: ownerNameInput.trim() || null,
          cityState: snapshot.cityState || null,
          phone: phoneInput.trim() || null,
          preferredContactMethod: preferredMethod,
          followUpNote: followUpNote.trim() || null,
          websiteConfirm: followUpHoneypot || undefined,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Could not save your request. Please try again.");
      }

      setHumanReviewRequested(true);
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              businessName: data.businessName || prev.businessName,
              cityState: data.cityState || prev.cityState,
              status: data.status || "NEEDS_HUMAN_REVIEW",
              humanReviewRequested: true,
            }
          : prev
      );

      // Strictly privacy-safe conversion signal — never passes email, phone, name, or URL
      trackPublicConversionEvent("discuss_results_submitted", "post_scan");
    } catch (err: any) {
      setEmailError(err.message || "Could not save your follow-up request. Please try again.");
    } finally {
      setSubmittingEmail(false);
    }
  };

  const handleResetScan = () => {
    setSnapshot(null);
    setShowAllFindings(false);
    setHumanReviewRequested(false);
    setSkippedQuestionnaire(false);
    setScanError("");
    setEmailError("");
    setUrlInput("");
    setPhoneInput("");
    setFollowUpNote("");
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete("scan");
      window.history.pushState({}, "", url.toString());
      sessionStorage.removeItem("baratrust_last_scan_token");
    } catch {}
  };

  if (restoring) {
    return (
      <div id="reality-check-form" className="lead-form" aria-live="polite">
        <p className="eyebrow" style={{ marginBottom: "8px" }}>
          Restoring Scan Results
        </p>
        <h3>Loading your automated snapshot...</h3>
        <p className="form-note">Fetching your saved scan results.</p>
      </div>
    );
  }

  // STEP 1: URL-FIRST ENTRY (NO EMAIL REQUIRED)
  if (!snapshot) {
    return (
      <form
        id="reality-check-form"
        className="lead-form"
        onSubmit={handleScanSubmit}
        aria-labelledby="intake-title"
        aria-describedby="intake-note form-availability"
        style={{ position: "relative" }}
      >
        <p className="eyebrow" style={{ marginBottom: "8px" }}>
          Free Reality Check — Automated Single-Link Scan
        </p>
        <h3 id="intake-title">Run a Free Website Check</h3>
        <p id="intake-note" style={{ marginTop: "8px", marginBottom: "20px" }}>
          Paste your website, Google Business page, or Facebook business page for an instant automated check of surface public signals.
        </p>

        <div aria-hidden="true" style={HONEYPOT_STYLE}>
          <label htmlFor="rc-website-confirm">
            Confirm Website
            <input
              id="rc-website-confirm"
              name="websiteConfirm"
              type="text"
              tabIndex={-1}
              autoComplete="off"
              value={scanHoneypot}
              onChange={(e) => setScanHoneypot(e.target.value)}
            />
          </label>
        </div>

        <label htmlFor="rc-website-input">
          Business URL
          <input
            id="rc-website-input"
            name="website"
            type="text"
            inputMode="url"
            autoCapitalize="none"
            spellCheck={false}
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="e.g., yourbusiness.com or facebook.com/yourbusiness"
            required
            disabled={scanning}
          />
        </label>

        <button className="btn primary full" type="submit" disabled={scanning}>
          {scanning ? "Scanning Your Business Link..." : "Run Free Reality Check"}
        </button>

        <p id="form-availability" className="form-note" style={{ marginTop: "12px" }}>
          <strong>No email required to see your initial snapshot.</strong> Free. No credit card. No obligation.
        </p>

        {variant !== "embedded" && (
          <div className="starter-note" style={{ marginTop: "18px", padding: "14px 16px" }}>
            <strong style={{ fontSize: "0.9rem" }}>Automated scan vs. personalized human report:</strong>
            <span style={{ fontSize: "0.86rem" }}>
              This free tool runs an instant automated check on one URL. Personalized human-researched reports (cross-checking menus &amp; hours across platforms, competitors, local events, and supplier value) are delivered monthly inside Business Pulse ($99/month), with optional implementation quoted separately upfront.
            </span>
          </div>
        )}

        {scanError && (
          <p
            id="form-status"
            className="form-note"
            role="alert"
            aria-live="assertive"
            style={{ color: "#b91c1c", fontWeight: 600, marginTop: "12px" }}
          >
            {scanError}
          </p>
        )}
      </form>
    );
  }

  const isHostedProfile =
    snapshot.sourceType === "hosted_profile" ||
    snapshot.scoreBreakdown?.sourceType === "hosted_profile";
  const platformLabel =
    snapshot.platformLabel ||
    snapshot.scoreBreakdown?.platformLabel ||
    "hosted business page";

  const {
    informationalFindings,
    passingFindings,
    failingFindings,
    unknownFindings,
    highlightedFindings,
    allScoredFindingsOrdered,
    allFindingsOrdered,
    hiddenFailingCount,
  } = partitionFunnelFindings(snapshot.findings, isHostedProfile);

  const visibleFindings = showAllFindings ? allFindingsOrdered : highlightedFindings;
  const hasMoreFindings = allFindingsOrdered.length > highlightedFindings.length;
  const scoreSummary =
    snapshot.overallScore !== null
      ? buildFunnelScoreSummary({
          overallScore: snapshot.overallScore,
          overallCoverage: snapshot.overallCoverage,
          passingCount: passingFindings.length,
          failingCount: failingFindings.length,
          unknownCount: unknownFindings.length,
        })
      : null;

  const displayTarget =
    snapshot.businessName ||
    snapshot.normalizedUrl.replace(/^https?:\/\/(www\.)?/i, "").split("/")[0] ||
    snapshot.website;

  const cleanDomainLabel =
    snapshot.normalizedUrl
      .replace(/^https?:\/\/(www\.)?/i, "")
      .replace(/\/.*$/, "")
      .trim() || snapshot.website;

  const scannedLinkLabel = isHostedProfile ? platformLabel : cleanDomainLabel;
  const snapshotHeader = resolveFunnelSnapshotHeader({
    isHostedProfile,
    restoredFromSavedScan: Boolean(snapshot.restoredFromSavedScan),
  });

  return (
    <div id="reality-check-form" className="lead-form" aria-live="polite" style={{ position: "relative" }}>
      {/* STEP 2: IMMEDIATE AUTOMATED VALUE BEFORE EMAIL */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "12px",
          flexWrap: "wrap",
          marginBottom: "8px",
        }}
      >
        <p className="eyebrow" style={{ margin: 0 }}>
          {snapshotHeader.eyebrow}
        </p>
        <button
          type="button"
          onClick={handleResetScan}
          style={{
            background: "transparent",
            border: "none",
            padding: 0,
            fontSize: "0.82rem",
            textDecoration: "underline",
            cursor: "pointer",
            color: "inherit",
            opacity: 0.8,
          }}
        >
          {snapshotHeader.resetActionLabel}
        </button>
      </div>

      <h3 id="intake-title" style={{ marginBottom: "6px" }}>
        {decodeHtmlEntities(displayTarget)}
      </h3>
      <p className="scanned-link-row">
        Scanned:{" "}
        <a
          href={snapshot.normalizedUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="scanned-link-anchor"
          title={snapshot.normalizedUrl}
        >
          <span>{scannedLinkLabel}</span>
          <span aria-hidden="true">↗</span>
        </a>
      </p>

      {/* Score & Coverage Box */}
      {isHostedProfile ? (
        <div className="starter-note" style={{ marginTop: "12px", marginBottom: "18px" }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "baseline",
              flexWrap: "wrap",
              gap: "8px",
            }}
          >
            <strong style={{ fontSize: "1.08rem" }}>Automated Score Withheld</strong>
            <span
              style={{
                fontSize: "0.78rem",
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: "0.05em",
                display: "inline",
              }}
            >
              {snapshot.confidence} Confidence ({snapshot.overallCoverage}% Coverage)
            </span>
          </div>
          <p style={{ margin: "8px 0 0", fontSize: "0.9rem", lineHeight: 1.5, color: "var(--muted)" }}>
            This is a {platformLabel}, not a standalone website, so we’ve withheld the website score. We verified the public signals this page exposes and deferred the rest for human review.
          </p>
        </div>
      ) : snapshot.overallScore !== null ? (
        <div className="starter-note" style={{ marginTop: "12px", marginBottom: "18px" }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "baseline",
              flexWrap: "wrap",
              gap: "8px",
            }}
          >
            <strong style={{ fontSize: "1.2rem" }}>{scoreSummary?.headline}</strong>
            <span
              style={{
                fontSize: "0.78rem",
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: "0.05em",
                display: "inline",
              }}
            >
              {snapshot.confidence} Confidence ({snapshot.overallCoverage}% Coverage)
            </span>
          </div>
          <p style={{ margin: "6px 0 0", fontSize: "0.9rem", lineHeight: 1.5, color: "var(--muted)" }}>
            {scoreSummary?.explanation}
          </p>
        </div>
      ) : (
        <div className="starter-note" style={{ marginTop: "12px", marginBottom: "18px" }}>
          <strong>
            Score Withheld —{" "}
            {snapshot.scanStatus === "blocked"
              ? "Firewall / Bot Protection Detected"
              : snapshot.scanStatus === "timeout"
              ? "Site Timed Out During Automated Probe"
              : "Insufficient Static HTML Coverage"}
          </strong>
          <p style={{ margin: "6px 0 0", fontSize: "0.9rem", lineHeight: 1.5, color: "var(--muted)" }}>
            We never invent or penalize your score when a site blocks automated crawlers, uses a social platform login wall, or renders primarily in the browser ({snapshot.overallCoverage}% static coverage). Instead, we mark unobservable checks as <strong style={{ display: "inline" }}>UNKNOWN</strong> so a human can inspect them directly.
          </p>
        </div>
      )}

      {/* Key Observable Findings */}
      {visibleFindings.length > 0 && (
        <div style={{ marginTop: "16px", marginBottom: "18px" }}>
          <strong style={{ display: "block", fontSize: "0.95rem", marginBottom: "10px" }}>
            What We Found
          </strong>
          <ul className="findings-list">
            {visibleFindings.map((f) => {
              const { badgeText, badgeModifier } = resolvePublicFindingBadge(f, isHostedProfile);

              let resolvedTitle = decodeHtmlEntities(f.title);
              let resolvedDetail = decodeHtmlEntities(f.supportingDetail);

              if (f.checkKey === "profile_category_or_services") {
                const quotedMatch = resolvedDetail.match(/:\s*"([\s\S]+)"\.?$/);
                if (f.state === "PASS" && quotedMatch?.[1]) {
                  const classified = classifyProfileSummaryText(quotedMatch[1]);
                  if (classified?.kind === "category") {
                    resolvedTitle = "Business Category";
                    resolvedDetail = `Business category detected on ${platformLabel}: "${classified.text}".`;
                  } else if (classified?.kind === "description") {
                    resolvedTitle = "Business Description / Offerings Signal";
                    resolvedDetail = `Public description or offerings signal detected on ${platformLabel}: "${classified.text}"${
                      classified.text.endsWith("…") ? "" : "."
                    }`;
                  }
                } else if (resolvedTitle === "Business Category & Offerings Summary") {
                  resolvedTitle =
                    f.state === "PASS"
                      ? "Business Description / Offerings Signal"
                      : "Business Category / Offerings Signal";
                }
              }

              return (
                <li key={f.checkKey} className="finding-card">
                  <div className="finding-card-header">
                    <span className="finding-card-title">{resolvedTitle}</span>
                    <span className={`finding-badge ${badgeModifier}`}>{badgeText}</span>
                  </div>
                  <span className="finding-card-detail">{resolvedDetail}</span>
                </li>
              );
            })}
          </ul>
          {hasMoreFindings && (
            <button
              type="button"
              onClick={() => setShowAllFindings((prev) => !prev)}
              style={{
                marginTop: "10px",
                background: "transparent",
                border: "none",
                padding: 0,
                fontSize: "0.84rem",
                fontWeight: 600,
                textDecoration: "underline",
                cursor: "pointer",
                color: "inherit",
              }}
            >
              {showAllFindings
                ? "Show fewer checks"
                : hiddenFailingCount > 0
                ? `View all ${allScoredFindingsOrdered.length} scored checks${
                    informationalFindings.length > 0
                      ? ` + ${informationalFindings.length} informational`
                      : ""
                  } (+${hiddenFailingCount} more flagged ${
                    hiddenFailingCount === 1 ? "area" : "areas"
                  })`
                : `View all ${allScoredFindingsOrdered.length} scored checks${
                    informationalFindings.length > 0
                      ? ` + ${informationalFindings.length} informational`
                      : ""
                  }`}
            </button>
          )}
        </div>
      )}

      {/* Clear Explanation of Automated Scan vs Personalized Human Report */}
      <div
        className="starter-note"
        style={{ marginTop: "14px", marginBottom: "22px", padding: "14px 16px" }}
      >
        <strong style={{ fontSize: "0.9rem", display: "block" }}>
          Automated scan vs. personalized human-researched report:
        </strong>
        <p
          style={{
            margin: "8px 0 0",
            fontSize: "0.84rem",
            lineHeight: 1.5,
            color: "var(--muted)",
          }}
        >
          <strong style={{ display: "inline", color: "var(--text)" }}>This Free Automated Scan ($0):</strong>{" "}
          {isHostedProfile
            ? "Instant software check of public business name, location signals, category/offerings text, and links exposed in static HTML on this single page."
            : "Instant software check of HTTPS security, mobile setup, search metadata, tap-to-call links, contact paths, and schema on this single URL."}
        </p>
        <p
          style={{
            margin: "6px 0 0",
            fontSize: "0.84rem",
            lineHeight: 1.5,
            color: "var(--muted)",
          }}
        >
          <strong style={{ display: "inline", color: "var(--text)" }}>Personalized Business Pulse ($99/month):</strong>{" "}
          Human research by Todd &amp; Noelah across third-party menus/listings, competitors, local events &amp; partnerships, and supplier value — delivered as <strong>1 written Monthly Business Pulse report</strong> (PDF/brief with source links &amp; Decision Cards) plus quick heads-ups in between only if something time-sensitive comes up. Act in-house for $0 extra; hands-on implementation is quoted upfront as a flat project fee.{" "}
          <em>(Complimentary one-time sample editions are prepared selectively by invitation.)</em>
        </p>
        {snapshot.scoreBreakdown?.browserEvidence?.status === "UNAVAILABLE" && (
          <p
            style={{
              margin: "6px 0 0",
              fontSize: "0.81rem",
              lineHeight: 1.45,
              color: "var(--muted)",
            }}
          >
            Note: This snapshot was evaluated from static HTML only; live browser-rendered layout checks were unavailable during this scan and are marked for human verification without affecting your score.
          </p>
        )}
      </div>

      {/* STEP 3: OPTIONAL "DISCUSS MY RESULTS" HUMAN FOLLOW-UP */}
      {!humanReviewRequested ? (
        <form
          onSubmit={handleDiscussResultsSubmit}
          style={{
            borderTop: "1px solid var(--line)",
            paddingTop: "20px",
            marginTop: "16px",
            display: "grid",
            gap: "14px",
            position: "relative",
          }}
        >
          <div>
            <p className="eyebrow" style={{ marginBottom: "6px" }}>
              OPTIONAL PERSONAL CONVERSATION
            </p>
            <h3 style={{ fontSize: "1.25rem", marginBottom: "8px" }}>
              Discuss My Results
            </h3>
            <p style={{ fontSize: "0.92rem", marginTop: 0, marginBottom: 0 }}>
              Want to talk through what this automated scan flagged, get a saved link to this snapshot, ask about Business Pulse ($99/month), or discuss an individual research or implementation project? Share your email below so Todd and Noelah can follow up personally — or book a 15-minute intro call directly.
            </p>
          </div>

          <div aria-hidden="true" style={HONEYPOT_STYLE}>
            <label htmlFor="rc-followup-confirm">
              Confirm Website
              <input
                id="rc-followup-confirm"
                name="websiteConfirm"
                type="text"
                tabIndex={-1}
                autoComplete="off"
                value={followUpHoneypot}
                onChange={(e) => setFollowUpHoneypot(e.target.value)}
              />
            </label>
          </div>

          <div>
            <label htmlFor="rc-email-input" style={{ marginBottom: 0 }}>
              Email address
              <input
                id="rc-email-input"
                name="email"
                type="email"
                autoComplete="email"
                aria-describedby="rc-email-privacy-note"
                placeholder="you@yourbusiness.com"
                value={emailInput}
                onChange={(e) => setEmailInput(e.target.value)}
                required
                disabled={submittingEmail}
              />
            </label>
            <p id="rc-email-privacy-note" className="form-note" style={{ marginTop: "6px" }}>
              No mass email list and no high-pressure pitch. Used only so Todd &amp; Noelah can send your snapshot link and follow up personally.
            </p>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "12px" }}>
            <label htmlFor="rc-owner-name-input" style={{ marginBottom: 0 }}>
              Your name (optional)
              <input
                id="rc-owner-name-input"
                name="ownerName"
                type="text"
                autoComplete="name"
                placeholder="First name"
                value={ownerNameInput}
                onChange={(e) => setOwnerNameInput(e.target.value)}
                disabled={submittingEmail}
              />
            </label>

            {!snapshot.businessName && (
              <label htmlFor="rc-business-name-input" style={{ marginBottom: 0 }}>
                Business name (optional)
                <input
                  id="rc-business-name-input"
                  name="businessName"
                  type="text"
                  autoComplete="organization"
                  placeholder="e.g., River City Plumbing"
                  value={businessNameInput}
                  onChange={(e) => setBusinessNameInput(e.target.value)}
                  disabled={submittingEmail}
                />
              </label>
            )}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "12px" }}>
            <label htmlFor="rc-preferred-method" style={{ marginBottom: 0 }}>
              Preferred follow-up (optional)
              <select
                id="rc-preferred-method"
                name="preferredContactMethod"
                value={preferredMethod}
                onChange={(e) => setPreferredMethod(e.target.value as PreferredFollowUpMethod)}
                disabled={submittingEmail}
              >
                <option value="EMAIL">Email note &amp; saved link</option>
                <option value="INTRO_CALL">15-minute intro call</option>
                <option value="PHONE">Phone call</option>
              </select>
            </label>

            <label htmlFor="rc-phone-input" style={{ marginBottom: 0 }}>
              Phone {preferredMethod === "PHONE" ? "(recommended)" : "(optional)"}
              <input
                id="rc-phone-input"
                name="phone"
                type="tel"
                autoComplete="tel"
                placeholder="502-555-0199"
                value={phoneInput}
                onChange={(e) => setPhoneInput(e.target.value)}
                disabled={submittingEmail}
              />
            </label>
          </div>

          <label htmlFor="rc-followup-note" style={{ marginBottom: 0 }}>
            Anything specific you want us to look at? (optional)
            <textarea
              id="rc-followup-note"
              name="followUpNote"
              rows={2}
              placeholder="e.g., Curious how our mobile page looks, or interested in how Business Pulse works."
              value={followUpNote}
              onChange={(e) => setFollowUpNote(e.target.value)}
              disabled={submittingEmail}
            />
          </label>

          <button className="btn primary full" type="submit" disabled={submittingEmail}>
            {submittingEmail ? "Sending Request..." : "Discuss My Results With Todd & Noelah"}
          </button>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "10px" }}>
            <BookingLink surface="post_scan" className="btn secondary full">
              Book a Free 15-Minute Conversation
            </BookingLink>
            <PulseCheckoutLink surface="post_scan" className="btn secondary full">
              Start Business Pulse — $99/mo
            </PulseCheckoutLink>
          </div>

          {emailError && (
            <p
              className="form-note"
              role="alert"
              style={{ color: "#b91c1c", fontWeight: 600, marginTop: "4px" }}
            >
              {emailError}
            </p>
          )}
        </form>
      ) : (
        /* STEP 4: CONFIRMATION & OPTIONAL OWNER CONTEXT AFTER FOLLOW-UP REQUEST */
        <div
          style={{
            borderTop: "1px solid var(--line)",
            paddingTop: "20px",
            marginTop: "16px",
          }}
        >
          <p className="eyebrow" style={{ marginBottom: "6px" }}>
            ✓ Follow-Up Requested
          </p>
          <h3 style={{ fontSize: "1.25rem", marginBottom: "8px" }}>
            Todd &amp; Noelah have your results.
          </h3>
          <p style={{ fontSize: "0.92rem", marginTop: 0, marginBottom: "16px" }}>
            We’ve saved your Reality Check snapshot and will follow up personally with your saved link and clear answers — including whether{" "}
            <strong>Business Pulse ($99/month)</strong> makes sense for your business.
          </p>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
              gap: "10px",
              marginBottom: "16px",
            }}
          >
            <BookingLink surface="post_scan" className="btn secondary full">
              Book a Free 15-Minute Conversation
            </BookingLink>
            <PulseCheckoutLink surface="post_scan" className="btn primary full">
              Start Business Pulse — $99/mo
            </PulseCheckoutLink>
          </div>

          {!skippedQuestionnaire && !snapshot.questionnaireCompleted ? (
            <div className="starter-note" style={{ marginTop: "14px" }}>
              <strong>Want to share what matters most to your business? (Optional)</strong>
              <span style={{ marginTop: "6px", marginBottom: "14px" }}>
                Answer a few quick questions about where customers come from, growth opportunities you care about, or recurring expenses worth questioning so we have real context before we talk.
              </span>
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                <Link
                  className="btn secondary full"
                  href={`/reality-check/${snapshot.shareToken}/questionnaire`}
                >
                  Share Optional Business Context (~2 min)
                </Link>
                <button
                  type="button"
                  className="btn secondary full"
                  onClick={() => setSkippedQuestionnaire(true)}
                >
                  Skip for Now
                </button>
              </div>
            </div>
          ) : (
            <div className="starter-note" style={{ marginTop: "14px" }}>
              <strong>You’re all set.</strong>
              <span>
                No further action needed. You can still{" "}
                <Link
                  href={`/reality-check/${snapshot.shareToken}/questionnaire`}
                  style={{ textDecoration: "underline", fontWeight: 700 }}
                >
                  add optional business context anytime
                </Link>
                .
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
