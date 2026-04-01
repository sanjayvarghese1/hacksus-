"use client";

import { useEffect, useState } from "react";
import { collection, query, where, onSnapshot, updateDoc, doc, deleteDoc, addDoc, getDocs, getDoc, Timestamp } from "firebase/firestore";
import { db } from "@/services/firebase";
import { useAuth } from "@/contexts/AuthContext";
import { runFullPipeline, ProposalAnalysis, JudgeResult, FullPipelineResult } from "@/services/aiService";
import RfpChatbot from "@/components/RfpChatbot";
import { generateProposalPDF } from "@/services/pdfGenerator";
import Link from "next/link";

function normalizeDoc(data: any): any {
  const result: any = {};
  for (const key of Object.keys(data)) {
    const val = data[key];
    if (val instanceof Timestamp) {
      result[key] = val.toDate().toLocaleDateString();
    } else {
      result[key] = val;
    }
  }
  return result;
}

export default function PostContractPage() {
  const { user, profile } = useAuth();
  const [mainTab, setMainTab] = useState<"generate" | "blank" | "responses">("generate");

  // Vendor Responses state
  const [myContracts, setMyContracts] = useState<any[]>([]);
  const [allProposals, setAllProposals] = useState<any[]>([]);
  const [selectedContract, setSelectedContract] = useState<string | null>(null);
  const [analyses, setAnalyses] = useState<Record<string, ProposalAnalysis>>({});
  const [judgeResult, setJudgeResult] = useState<JudgeResult | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisProgress, setAnalysisProgress] = useState<string>("");
  const [loadingResponses, setLoadingResponses] = useState(true);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [acceptingId, setAcceptingId] = useState<string | null>(null);

  // Fetch user's contracts
  useEffect(() => {
    if (!user) return;
    const q = query(collection(db, "contracts"), where("posted_by", "==", user.uid));
    const unsub = onSnapshot(q, (snap) => {
      const contracts = snap.docs.map((d) => ({ contract_id: d.id, ...normalizeDoc(d.data()) }));
      setMyContracts(contracts);
      setLoadingResponses(false);
    });
    return () => unsub();
  }, [user]);

  // Auto-select first contract if none selected
  useEffect(() => {
    if (myContracts.length > 0 && !selectedContract) {
      setSelectedContract(myContracts[0].contract_id);
    }
  }, [myContracts, selectedContract]);

  // Fetch proposals for selected contract
  useEffect(() => {
    if (!selectedContract) { setAllProposals([]); return; }
    const q = query(collection(db, "proposals"), where("contract_id", "==", selectedContract));
    const unsub = onSnapshot(q, (snap) => {
      setAllProposals(snap.docs.map((d) => ({ proposal_id: d.id, ...normalizeDoc(d.data()) })));
    });
    return () => unsub();
  }, [selectedContract]);

  const runAIAnalysis = async () => {
    const contract = myContracts.find((c) => c.contract_id === selectedContract);
    if (!contract || allProposals.length === 0) return;
    setAnalyzing(true);
    setAnalysisProgress(`Agent 1 + 2: Processing ${allProposals.length} vendor(s)...`);
    try {
      const vendors = allProposals.map((p: any) => ({
        vendor_name: p.vendor_name,
        price: p.price,
        timeline: p.timeline,
        experience: p.experience,
        proposal_data: p.proposal_data,
      }));

      const result: FullPipelineResult = await runFullPipeline(
        {
          title: contract.title,
          description: contract.description,
          budget: contract.budget,
          deadline: contract.deadline,
          certifications: contract.required_certifications,
        },
        vendors
      );

      const newAnalyses: Record<string, ProposalAnalysis> = {};
      for (let i = 0; i < allProposals.length; i++) {
        const p = allProposals[i];
        const score = result.vendor_scores[i];
        if (score) {
          newAnalyses[p.proposal_id] = score;
          await updateDoc(doc(db, "proposals", p.proposal_id), {
            ai_score: score.overall_score,
            risk_level: score.risk_flags.length > 0 ? "High" : "Low",
          });
        }
      }
      setAnalyses(newAnalyses);
      if (result.judge) {
        setJudgeResult(result.judge);
        setAnalysisProgress("Agent 3 (Judge): Comparative analysis complete!");
      } else {
        setAnalysisProgress("Scoring complete");
      }
    } catch (err: any) {
      console.error("Pipeline error:", err?.message || err);
      setAnalysisProgress(`Error: ${err?.message || err}`);
    }
    setAnalyzing(false);
  };

  const acceptProposal = async (proposalId: string) => {
    if (!selectedContract || !user || acceptingId) return;
    const confirmed = window.confirm("Accept this proposal? All other proposals will be rejected.");
    if (!confirmed) return;
    setAcceptingId(proposalId);
    try {
      const contract = myContracts.find((c) => c.contract_id === selectedContract);
      const acceptedProposal = allProposals.find((p: any) => p.proposal_id === proposalId);
      if (!contract || !acceptedProposal) throw new Error("Contract or proposal not found");
      const ownerName = profile?.company_name || user.displayName || user.email || "Contract Owner";

      // 1. Mark accepted proposal
      await updateDoc(doc(db, "proposals", proposalId), { status: "accepted", accepted_at: Timestamp.now() });

      // 2. Reject all other proposals + send rejection messages/notifications
      const otherProposals = allProposals.filter((p: any) => p.proposal_id !== proposalId);
      for (const p of otherProposals) {
        await updateDoc(doc(db, "proposals", p.proposal_id), { status: "rejected", rejected_at: Timestamp.now() });
        await addDoc(collection(db, "messages"), {
          sender_id: user.uid, receiver_id: p.vendor_id,
          text: `Thank you for your proposal for "${contract.title}". After careful review, we have decided to go with another vendor. We appreciate your effort and hope to collaborate in the future.`,
          timestamp: Timestamp.now(),
        });
        await addDoc(collection(db, "notifications"), {
          user_id: p.vendor_id, type: "proposal_rejected",
          message: `Your proposal for "${contract.title}" was not selected.`,
          read: false, timestamp: Timestamp.now(),
        });
      }

      // 3. Close the contract
      await updateDoc(doc(db, "contracts", selectedContract), { status: "closed" });

      // 4. Send acceptance message + notification to winner
      await addDoc(collection(db, "messages"), {
        sender_id: user.uid, receiver_id: acceptedProposal.vendor_id,
        text: `Congratulations! Your proposal for "${contract.title}" has been accepted by ${ownerName}. We look forward to working with you. Please reach out to discuss next steps.`,
        timestamp: Timestamp.now(),
      });
      await addDoc(collection(db, "notifications"), {
        user_id: acceptedProposal.vendor_id, type: "proposal_accepted",
        message: `Your proposal for "${contract.title}" has been accepted!`,
        read: false, timestamp: Timestamp.now(),
      });

      // 5. Send email via API
      const vendorSnap = await getDoc(doc(db, "users", acceptedProposal.vendor_id));
      const vendorEmail = vendorSnap.data()?.email;
      let emailSent = false;
      if (vendorEmail) {
        try {
          const res = await fetch("/api/proposals/accept", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              vendorEmail, vendorName: acceptedProposal.vendor_name,
              contractTitle: contract.title, acceptedByName: ownerName,
              price: acceptedProposal.price, timeline: acceptedProposal.timeline,
            }),
          });
          const data = await res.json();
          emailSent = data.emailSent;
        } catch { /* email is best-effort */ }
      }

      alert(`Proposal by ${acceptedProposal.vendor_name} accepted! ${otherProposals.length} other proposal(s) rejected.${emailSent ? " Email sent." : ""}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      alert(`Error: ${msg}`);
    }
    setAcceptingId(null);
  };

  if (!user) {
    return (
      <div className="min-h-[60vh] flex items-center justify-center">
        <div className="text-center">
          <div className="w-16 h-16 bg-[var(--surface)] rounded-full flex items-center justify-center mx-auto mb-4">
            <svg className="w-8 h-8 text-[var(--muted)]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/></svg>
          </div>
          <p className="text-[var(--muted)] font-medium">Please sign in to post a contract</p>
        </div>
      </div>
    );
  }

  const sortedProposals = [...allProposals].sort((a, b) => {
    const sA = analyses[a.proposal_id]?.overall_score ?? a.ai_score ?? 0;
    const sB = analyses[b.proposal_id]?.overall_score ?? b.ai_score ?? 0;
    return sB - sA;
  });

  return (
    <div className="max-w-4xl mx-auto px-4 py-8">
      <div className="mb-8">
        <h1 className="text-2xl font-bold text-[var(--foreground)]">Post a Contract / RFP</h1>
        <p className="text-sm text-[var(--muted)] mt-1">Create contracts, manage RFPs, and review vendor proposals.</p>
      </div>

      {/* Main 3 Tabs */}
      <div className="flex border-b border-[var(--divider)] mb-6">
        <button onClick={() => setMainTab("generate")} className={`tab-btn ${mainTab === "generate" ? "active" : ""}`}>
          <span className="flex items-center gap-2">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
            Generate RFP
          </span>
        </button>
        <button onClick={() => setMainTab("blank")} className={`tab-btn ${mainTab === "blank" ? "active" : ""}`}>
          <span className="flex items-center gap-2">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"/></svg>
            My Contracts
          </span>
        </button>
        <button onClick={() => setMainTab("responses")} className={`tab-btn ${mainTab === "responses" ? "active" : ""}`}>
          <span className="flex items-center gap-2">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z"/></svg>
            Vendor Responses
          </span>
        </button>
      </div>

      {/* ─── TAB 1: Generate RFP ─── */}
      {mainTab === "generate" && (
        <RfpChatbot onSaved={() => setMainTab("blank")} />
      )}

      {/* ─── TAB 2: My Contracts (blank/overview) ─── */}
      {mainTab === "blank" && (
        <div className="card !p-0 overflow-hidden">
          <div className="p-6 sm:p-8">
            <h2 className="text-lg font-semibold text-[var(--foreground)] mb-4">My Contracts</h2>
            {loadingResponses ? (
              <p className="text-sm text-[var(--muted)] text-center py-10">Loading...</p>
            ) : myContracts.length === 0 ? (
              <div className="text-center py-12">
                <div className="w-14 h-14 bg-[var(--surface)] rounded-full flex items-center justify-center mx-auto mb-3">
                  <svg className="w-7 h-7 text-[var(--muted)]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
                </div>
                <p className="text-sm text-[var(--muted)] mb-1">You haven&apos;t posted any contracts yet.</p>
                <p className="text-xs text-[var(--muted)]">Go to the &quot;Generate RFP&quot; tab to create your first contract.</p>
              </div>
            ) : (
              <div className="space-y-3">
                {myContracts.map((c) => (
                  <div key={c.contract_id} className="flex items-center justify-between p-4 border border-[var(--divider)] rounded-xl hover:bg-[var(--surface)] transition-all group">
                    <Link href={`/contracts/${c.contract_id}`} className="min-w-0 flex-1">
                      <p className="font-medium text-[var(--foreground)] group-hover:text-[var(--primary)] transition-colors truncate">{c.title}</p>
                      <p className="text-xs text-[var(--muted)] mt-0.5">{c.industry || "General"} · Budget: ${c.budget || "N/A"} · {c.created_at}</p>
                    </Link>
                    <div className="flex items-center gap-2 ml-3 shrink-0">
                      <span className={`text-xs px-2.5 py-1 rounded-full font-medium ${
                        c.status === "open" ? "badge-open" : c.status === "draft" ? "bg-amber-100 text-amber-700" : "badge-closed"
                      }`}>
                        {c.status}
                      </span>
                      {c.status === "draft" && (
                        <button
                          onClick={async () => {
                            await updateDoc(doc(db, "contracts", c.contract_id), { status: "open" });
                          }}
                          className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-full bg-emerald-100 text-emerald-700 hover:bg-emerald-200 transition-colors"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7"/></svg>
                          Approve
                        </button>
                      )}
                      <button
                        onClick={async () => {
                          if (deletingId === c.contract_id) return;
                          const confirmed = window.confirm(`Delete "${c.title}"? This cannot be undone.`);
                          if (!confirmed) return;
                          setDeletingId(c.contract_id);
                          try {
                            await deleteDoc(doc(db, "contracts", c.contract_id));
                          } catch (err) {
                            console.error("Delete failed:", err);
                          }
                          setDeletingId(null);
                        }}
                        disabled={deletingId === c.contract_id}
                        className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-full bg-red-100 text-red-600 hover:bg-red-200 transition-colors disabled:opacity-50"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                        {deletingId === c.contract_id ? "Deleting..." : "Delete"}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ─── TAB 3: Vendor Responses ─── */}
      {mainTab === "responses" && (
        <div className="space-y-6">
          {/* Contract selector */}
          {myContracts.length > 0 && (
            <div className="card p-5">
              <label className="block text-sm font-medium text-[var(--foreground)] mb-2">Select Contract</label>
              <select value={selectedContract || ""} onChange={(e) => { setSelectedContract(e.target.value); setAnalyses({}); }} className="input-field">
                {myContracts.map((c) => (
                  <option key={c.contract_id} value={c.contract_id}>{c.title} ({c.status})</option>
                ))}
              </select>
            </div>
          )}

          <div className="card !p-0 overflow-hidden">
            <div className="p-6 sm:p-8">
              {loadingResponses ? (
                <p className="text-sm text-[var(--muted)] text-center py-10">Loading...</p>
              ) : myContracts.length === 0 ? (
                <div className="text-center py-12">
                  <div className="w-14 h-14 bg-[var(--surface)] rounded-full flex items-center justify-center mx-auto mb-3">
                    <svg className="w-7 h-7 text-[var(--muted)]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z"/></svg>
                  </div>
                  <p className="text-sm text-[var(--muted)]">No contracts yet. Post a contract first to receive vendor proposals.</p>
                </div>
              ) : allProposals.length === 0 ? (
                <div className="text-center py-12">
                  <div className="w-14 h-14 bg-[var(--surface)] rounded-full flex items-center justify-center mx-auto mb-3">
                    <svg className="w-7 h-7 text-[var(--muted)]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M20 13V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7m16 0v5a2 2 0 01-2 2H6a2 2 0 01-2-2v-5m16 0h-2.586a1 1 0 00-.707.293l-2.414 2.414a1 1 0 01-.707.293h-3.172a1 1 0 01-.707-.293l-2.414-2.414A1 1 0 006.586 13H4"/></svg>
                  </div>
                  <p className="text-sm text-[var(--muted)]">No proposals received for this contract yet.</p>
                </div>
              ) : (
                <div className="space-y-5">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-sm text-[var(--muted)]">{allProposals.length} proposal{allProposals.length !== 1 ? "s" : ""} received</p>
                      {analysisProgress && <p className="text-xs text-violet-600 mt-1">{analysisProgress}</p>}
                    </div>
                    <button onClick={runAIAnalysis} disabled={analyzing} className="inline-flex items-center gap-2 bg-violet-600 text-white px-5 py-2 rounded-full text-sm font-medium hover:bg-violet-700 disabled:opacity-50 transition-all shadow-sm">
                      {analyzing ? <><div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />Analyzing...</> : <><svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z"/></svg>Run AI Analysis</>}
                    </button>
                  </div>

                  {/* Judge Recommendation */}
                  {judgeResult?.final_recommendation_view && (
                    <div className="bg-emerald-50 border border-emerald-200/60 rounded-xl p-5 space-y-3">
                      <div className="flex items-center gap-2 mb-1">
                        <svg className="w-5 h-5 text-emerald-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
                        <p className="text-sm font-bold text-emerald-800">AI Judge Recommendation</p>
                      </div>
                      <p className="text-lg font-semibold text-emerald-700">{judgeResult.final_recommendation_view.recommended_vendor}</p>
                      <p className="text-sm font-medium text-emerald-800">{judgeResult.final_recommendation_view.headline}</p>
                      <p className="text-sm text-emerald-700">{judgeResult.final_recommendation_view.summary}</p>
                      {judgeResult.final_recommendation_view.why_this_vendor_won?.length > 0 && (
                        <div>
                          <p className="text-xs font-semibold text-emerald-800 mb-1">Why this vendor won:</p>
                          <ul className="text-xs text-emerald-700 list-disc list-inside space-y-0.5">
                            {judgeResult.final_recommendation_view.why_this_vendor_won.map((r: string, i: number) => <li key={i}>{r}</li>)}
                          </ul>
                        </div>
                      )}
                      {judgeResult.final_recommendation_view.key_tradeoffs?.length > 0 && (
                        <div>
                          <p className="text-xs font-semibold text-amber-700 mb-1">Key tradeoffs:</p>
                          <ul className="text-xs text-amber-600 list-disc list-inside space-y-0.5">
                            {judgeResult.final_recommendation_view.key_tradeoffs.map((t: string, i: number) => <li key={i}>{t}</li>)}
                          </ul>
                        </div>
                      )}
                      {judgeResult.final_recommendation_view.other_vendors_snapshot?.length > 0 && (
                        <div className="mt-2 pt-2 border-t border-emerald-200/60">
                          <p className="text-xs font-semibold text-slate-600 mb-2">Other Vendors</p>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {judgeResult.final_recommendation_view.other_vendors_snapshot.map((v: any, i: number) => (
                              <div key={i} className="bg-white/60 rounded-lg p-2.5 border border-slate-200/40">
                                <div className="flex justify-between items-center mb-0.5">
                                  <p className="text-xs font-medium text-slate-700">{v.vendor_name}</p>
                                  <span className={`text-xs font-bold ${v.score >= 70 ? "text-emerald-600" : v.score >= 50 ? "text-amber-600" : "text-red-600"}`}>{v.score}</span>
                                </div>
                                <p className="text-xs text-slate-500">{v.label}</p>
                                <p className="text-xs text-slate-500 mt-0.5">{v.note}</p>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Comparative Ranking */}
                  {judgeResult?.comparative_analysis && (
                    <details className="group">
                      <summary className="text-sm text-violet-600 hover:text-violet-700 cursor-pointer font-medium flex items-center gap-1.5">
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"/></svg>
                        View Comparative Ranking
                      </summary>
                      <div className="mt-3 space-y-2">
                        <p className="text-sm text-[var(--muted)]">{judgeResult.comparative_analysis.selection_summary}</p>
                        {judgeResult.comparative_analysis.ranking?.map((r: any, i: number) => (
                          <div key={i} className={`border rounded-lg p-3 ${i === 0 ? "border-emerald-300 bg-emerald-50/50" : "border-[var(--divider)]"}`}>
                            <div className="flex justify-between items-center mb-1">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-bold text-[var(--muted)]">#{i + 1}</span>
                                <p className="text-sm font-semibold text-[var(--foreground)]">{r.vendor_name}</p>
                              </div>
                              <div className="flex items-center gap-2">
                                <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                                  r.comparative_recommendation === "Best Fit" ? "bg-emerald-100 text-emerald-700" :
                                  r.comparative_recommendation === "Strong Candidate" ? "bg-blue-100 text-blue-700" :
                                  r.comparative_recommendation === "Qualified but Weaker Fit" ? "bg-amber-100 text-amber-700" :
                                  r.comparative_recommendation === "High Risk" ? "bg-red-100 text-red-700" :
                                  "bg-slate-100 text-slate-600"
                                }`}>{r.comparative_recommendation}</span>
                                <span className={`text-sm font-bold ${r.final_score >= 70 ? "text-emerald-600" : r.final_score >= 50 ? "text-amber-600" : "text-red-600"}`}>{r.final_score}</span>
                              </div>
                            </div>
                            <p className="text-xs text-[var(--muted)]">{r.why}</p>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}

                  {/* Fallback: no Judge yet */}
                  {!judgeResult && sortedProposals.length > 0 && analyses[sortedProposals[0].proposal_id] && (
                    <div className="bg-emerald-50 border border-emerald-200/60 rounded-xl p-5">
                      <p className="text-sm font-semibold text-emerald-800 mb-1">Top Scored Vendor</p>
                      <p className="text-emerald-700 font-medium">{sortedProposals[0].vendor_name}</p>
                      <p className="text-sm text-emerald-600">
                        Score: {analyses[sortedProposals[0].proposal_id]?.overall_score}/100 · {analyses[sortedProposals[0].proposal_id]?.independent_recommendation}
                      </p>
                    </div>
                  )}

                  {/* Proposal Cards */}
                  {sortedProposals.map((p, idx) => {
                    const analysis = analyses[p.proposal_id];
                    const score = analysis?.overall_score ?? p.ai_score;
                    const risk = analysis?.risk_flags?.length ? "High" : p.risk_level || "Pending";
                    const isAccepted = p.status === "accepted";
                    const isRejected = p.status === "rejected";
                    const hasDecision = allProposals.some((pr: any) => pr.status === "accepted" || pr.status === "rejected");
                    return (
                      <div key={p.proposal_id} className={`border rounded-xl p-5 ${
                        isAccepted ? "border-emerald-300 bg-emerald-50/30 ring-2 ring-emerald-200" :
                        isRejected ? "border-red-200 bg-red-50/20 opacity-70" :
                        idx === 0 && score ? "border-[var(--divider)] ring-2 ring-emerald-200" :
                        "border-[var(--divider)]"
                      }`}>
                        {/* Status banner */}
                        {isAccepted && (
                          <div className="flex items-center gap-2 mb-3 pb-3 border-b border-emerald-200">
                            <svg className="w-5 h-5 text-emerald-600" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd"/></svg>
                            <span className="text-sm font-semibold text-emerald-700">Accepted</span>
                          </div>
                        )}
                        {isRejected && (
                          <div className="flex items-center gap-2 mb-3 pb-3 border-b border-red-200">
                            <svg className="w-5 h-5 text-red-500" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd"/></svg>
                            <span className="text-sm font-semibold text-red-600">Rejected</span>
                          </div>
                        )}
                        <div className="flex justify-between items-start mb-2">
                          <div>
                            <p className="font-semibold text-[var(--foreground)]">{p.vendor_name}</p>
                            <p className="text-xs text-[var(--muted)]">{p.proposal_type === "generated" ? "Generated proposal" : "Uploaded proposal"} · {p.created_at}</p>
                          </div>
                          <div className="flex items-center gap-2">
                            {analysis?.independent_recommendation && (
                              <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                                analysis.independent_recommendation === "Strongly Recommended" ? "bg-emerald-100 text-emerald-700" :
                                analysis.independent_recommendation === "Recommended" ? "bg-blue-100 text-blue-700" :
                                analysis.independent_recommendation === "Consider" ? "bg-amber-100 text-amber-700" :
                                analysis.independent_recommendation === "Risky" ? "bg-red-100 text-red-600" :
                                "bg-slate-100 text-slate-500"
                              }`}>{analysis.independent_recommendation}</span>
                            )}
                            <span className={`px-2.5 py-1 rounded-full text-xs font-medium ${risk === "Low" ? "badge-open" : risk === "High" ? "badge-closed" : "bg-[var(--surface)] text-[var(--muted)]"}`}>{risk}</span>
                            {score != null && (
                              <span className={`text-sm font-bold ${score >= 70 ? "text-emerald-600" : score >= 50 ? "text-amber-600" : "text-red-600"}`}>{score}/100</span>
                            )}
                          </div>
                        </div>
                        <div className="flex gap-4 text-sm text-[var(--muted)] mb-2">
                          <span>Price: <span className="font-medium text-[var(--foreground)]">${p.price}</span></span>
                          <span>Timeline: <span className="font-medium text-[var(--foreground)]">{p.timeline}</span></span>
                        </div>
                        {p.experience && <p className="text-sm text-[var(--muted)] leading-relaxed mb-3">{p.experience}</p>}

                        {p.proposal_data && (
                          <div className="space-y-2">
                            <button
                              onClick={() => {
                                try {
                                  const data = JSON.parse(p.proposal_data);
                                  const pdfDoc = generateProposalPDF(data);
                                  const blob = pdfDoc.output("blob");
                                  const url = URL.createObjectURL(blob);
                                  window.open(url, "_blank");
                                  setTimeout(() => URL.revokeObjectURL(url), 30000);
                                } catch (e) { console.error("PDF generation failed:", e); alert("Failed to generate PDF."); }
                              }}
                              className="inline-flex items-center gap-1.5 text-sm text-[var(--primary)] hover:text-[var(--primary-hover)] font-medium"
                            >
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /></svg>
                              View PDF
                            </button>
                            <button
                              onClick={() => {
                                try {
                                  const data = JSON.parse(p.proposal_data);
                                  const pdfDoc = generateProposalPDF(data);
                                  pdfDoc.save(p.proposal_file_name || "proposal.pdf");
                                } catch (e) { console.error("PDF download failed:", e); alert("Failed to download PDF."); }
                              }}
                              className="inline-flex items-center gap-1.5 text-sm text-[var(--primary)] hover:text-[var(--primary-hover)] font-medium ml-4"
                            >
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                              Download PDF
                            </button>
                          </div>
                        )}

                        {!p.proposal_data && p.proposal_file && (
                          String(p.proposal_file).startsWith("data:") ? (
                            <div className="space-y-2">
                              <a
                                href={p.proposal_file}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1.5 text-sm text-[var(--primary)] hover:text-[var(--primary-hover)] font-medium"
                              >
                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /></svg>
                                Open Uploaded File
                              </a>
                              <a
                                href={p.proposal_file}
                                download={p.proposal_file_name || "uploaded-proposal"}
                                className="inline-flex items-center gap-1.5 text-sm text-[var(--primary)] hover:text-[var(--primary-hover)] font-medium ml-4"
                              >
                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                                Download Uploaded File
                              </a>
                            </div>
                          ) : (
                            <details className="group">
                              <summary className="text-sm text-[var(--primary)] hover:text-[var(--primary-hover)] cursor-pointer font-medium">View Proposal Document</summary>
                              <div className="mt-2 bg-[var(--surface)] rounded-lg p-4 text-sm text-[var(--foreground)] whitespace-pre-wrap font-mono max-h-60 overflow-y-auto border border-[var(--divider)]">
                                {p.proposal_file}
                              </div>
                            </details>
                          )
                        )}

                        {analysis && (
                          <div className="mt-3 pt-3 border-t border-[var(--divider)]">
                            <p className="text-sm text-[var(--muted)] mb-2">{analysis.analysis_summary}</p>
                            <div className="grid grid-cols-5 gap-2 text-xs">
                              <div className="bg-blue-50 rounded-lg p-2 text-center"><p className="text-[var(--muted)]">Technical</p><p className="font-bold text-blue-600">{analysis.criterion_scores?.technical_fit?.score ?? "–"}%</p></div>
                              <div className="bg-green-50 rounded-lg p-2 text-center"><p className="text-[var(--muted)]">Cost</p><p className="font-bold text-green-600">{analysis.criterion_scores?.cost_efficiency?.score ?? "–"}%</p></div>
                              <div className="bg-purple-50 rounded-lg p-2 text-center"><p className="text-[var(--muted)]">Experience</p><p className="font-bold text-purple-600">{analysis.criterion_scores?.relevant_experience?.score ?? "–"}%</p></div>
                              <div className="bg-yellow-50 rounded-lg p-2 text-center"><p className="text-[var(--muted)]">Timeline</p><p className="font-bold text-yellow-600">{analysis.criterion_scores?.timeline_fit?.score ?? "–"}%</p></div>
                              <div className="bg-red-50 rounded-lg p-2 text-center"><p className="text-[var(--muted)]">Compliance</p><p className="font-bold text-red-600">{analysis.criterion_scores?.compliance_completeness?.score ?? "–"}%</p></div>
                            </div>
                            <details className="mt-2 group">
                              <summary className="text-xs text-violet-600 cursor-pointer font-medium">View detailed reasons</summary>
                              <div className="mt-2 space-y-1.5 text-xs text-[var(--muted)]">
                                {analysis.criterion_scores && Object.entries(analysis.criterion_scores).map(([key, val]: [string, any]) => (
                                  <div key={key} className="bg-[var(--surface)] rounded-lg p-2">
                                    <p className="font-medium text-[var(--foreground)] capitalize">{key.replace(/_/g, " ")}: {val?.score ?? "–"}/100</p>
                                    <p>{val?.reason}</p>
                                  </div>
                                ))}
                              </div>
                            </details>
                            {(analysis.strengths?.length > 0 || analysis.weaknesses?.length > 0) && (
                              <div className="grid grid-cols-2 gap-2 mt-2">
                                {analysis.strengths?.length > 0 && (
                                  <div>
                                    <p className="text-xs font-medium text-emerald-700 mb-1">Strengths</p>
                                    <ul className="text-xs text-emerald-600 list-disc list-inside space-y-0.5">{analysis.strengths.map((s: string, i: number) => <li key={i}>{s}</li>)}</ul>
                                  </div>
                                )}
                                {analysis.weaknesses?.length > 0 && (
                                  <div>
                                    <p className="text-xs font-medium text-amber-700 mb-1">Weaknesses</p>
                                    <ul className="text-xs text-amber-600 list-disc list-inside space-y-0.5">{analysis.weaknesses.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>
                                  </div>
                                )}
                              </div>
                            )}
                            {analysis.risk_flags?.length > 0 && (
                              <div className="mt-2">
                                <p className="text-xs font-medium text-red-600">Risk Flags:</p>
                                <ul className="text-xs text-red-500 list-disc list-inside">{analysis.risk_flags.map((f: string, i: number) => <li key={i}>{f}</li>)}</ul>
                              </div>
                            )}
                          </div>
                        )}

                        {/* Accept / Status buttons */}
                        {!isAccepted && !isRejected && !hasDecision && (
                          <div className="mt-4 pt-3 border-t border-[var(--divider)] flex justify-end">
                            <button
                              onClick={() => acceptProposal(p.proposal_id)}
                              disabled={!!acceptingId}
                              className="inline-flex items-center gap-2 bg-emerald-600 text-white px-5 py-2 rounded-lg text-sm font-medium hover:bg-emerald-700 disabled:opacity-50 transition-all shadow-sm"
                            >
                              {acceptingId === p.proposal_id ? (
                                <><div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />Accepting...</>
                              ) : (
                                <><svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7"/></svg>Accept Proposal</>
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
