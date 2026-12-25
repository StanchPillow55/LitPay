'use client';

import { useState, useEffect } from 'react';
import { api } from '@/lib/api-client';
import type { Article, Session, ProgressEvent, LedgerEntry } from '@/types/api';
import { ProgressSteps } from '@/components/session/ProgressSteps';
import { LiveLog } from '@/components/session/LiveLog';
import { CostBreakdown } from '@/components/session/CostBreakdown';
import { BudgetPill } from '@/components/shared/BudgetPill';
import { Button } from '@/components/shared/Button';

interface PageProps {
  params: { id: string };
}

export default function SessionPage({ params }: PageProps) {
  const { id } = params;
  const [session, setSession] = useState<Session | null>(null);
  const [events, setEvents] = useState<ProgressEvent[]>([]);
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [currentStep, setCurrentStep] = useState<'discovery' | 'enrichment' | 'synthesis' | 'completed'>('discovery');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [synthesizing, setSynthesizing] = useState(false);
  const [enrichTotal, setEnrichTotal] = useState(0);
  const [articles, setArticles] = useState<Article[]>([]);
  const [researchQuery, setResearchQuery] = useState<string>('');

  // Load session data
  useEffect(() => {
    const loadSession = async () => {
      try {
        const sessionData = await api.getSession(id);
        setSession(sessionData);
        if (sessionData.status === 'completed') setCurrentStep('completed');
        
        const ledgerData = await api.getLedger(id);
        setLedger(ledgerData);
        
        // Get extracted query from uploaded file artifact
        const artifacts = await api.getArtifacts(id);
        const query = artifacts.map((a) => a.metadata.query || a.metadata.extractedQuery).find(Boolean);
        if (query) setResearchQuery(query);

        setLoading(false);
      } catch (err: any) {
        setError(err.response?.data?.error || 'Failed to load session');
        setLoading(false);
      }
    };

    loadSession();

    // Live updates from the server. The browser reconnects by itself if the
    // connection drops.
    const source = new EventSource(api.eventsUrl(id));
    source.addEventListener('session', (e) => {
      const next: Session = JSON.parse((e as MessageEvent).data);
      setSession(prev => (prev ? { ...prev, ...next, budget: prev.budget } : next));
    });
    source.addEventListener('progress', (e) => {
      const event: ProgressEvent = JSON.parse((e as MessageEvent).data);
      setEvents(prev => [...prev, event]);
      if (event.type === 'enrichment') api.getLedger(id).then(setLedger).catch(() => {});
    });
    return () => source.close();
  }, [id]);

  // Start discovery workflow
  const handleStartDiscovery = async () => {
    if (!session || !researchQuery) return;

    setError(null);
    setDiscovering(true);
    setCurrentStep('discovery');

    try {
      // Call discovery API with extracted query
      const searchResults = await api.search(session.id, researchQuery);
      setArticles(searchResults.articles);

      setDiscovering(false);

      // Only proceed to enrichment if papers were found
      if (searchResults.articles.length === 0) {
        setError('No papers scored high enough. Try a different query.');
        return;
      }

      setCurrentStep('enrichment');

      // Start enrichment on top 5 with valid DOIs
      const validDois = searchResults.articles
        .slice(0, 5)
        .map(a => a.doi)
        .filter(doi => doi && doi.trim() !== '');
      
      if (validDois.length > 0) {
        await handleStartEnrichment(validDois);
      } else {
        setError('Papers found but no valid DOIs available');
      }
    } catch (err: any) {
      setError(err.response?.data?.error || 'Discovery failed');
      setDiscovering(false);
    }
  };

  // Start enrichment workflow
  const handleStartEnrichment = async (dois: string[]) => {
    if (!session || !dois || dois.length === 0) {
      console.error('Invalid enrichment parameters:', { session: !!session, dois });
      return;
    }

    setEnriching(true);
    setEnrichTotal(dois.length);

    try {
      const enrichResponse = await api.enrich(session.id, dois);

      if (enrichResponse.successCount === 0) {
        setError(enrichResponse.results[0]?.error || 'No papers could be purchased');
        setCurrentStep('discovery');
        setEnriching(false);
        return;
      }

      setCurrentStep('synthesis');
      setEnriching(false);

      await handleSynthesis();
    } catch (err: any) {
      setError(err.response?.data?.error || 'Enrichment failed');
      setCurrentStep('discovery');
      setEnriching(false);
    }
  };

  // Writes the report. Can be retried without buying the papers again.
  const handleSynthesis = async () => {
    setError(null);
    setSynthesizing(true);
    try {
      await api.synthesize(id);
      setSession(await api.getSession(id));
      setLedger(await api.getLedger(id));
      setCurrentStep('completed');
    } catch (err: any) {
      setError(err.response?.data?.error || 'Synthesis failed');
    } finally {
      setSynthesizing(false);
    }
  };


  if (loading) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <div className="flex items-center justify-center">
          <div className="text-center">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-indigo-600 mx-auto mb-4" />
            <p className="text-gray-600">Loading session...</p>
          </div>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <div className="bg-red-50 border border-red-200 rounded-lg p-6">
          <p className="text-red-800">{error || 'Session not found'}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      {/* Header */}
      <div className="flex justify-between items-center mb-8">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">Research Session</h1>
          <p className="text-sm text-gray-500 mt-1">Session ID: {id.substring(0, 8)}...</p>
        </div>
        <BudgetPill 
          remainingCents={(session.budget?.session.limit ?? 1500) - session.totalCostCents}
          totalCents={session.budget?.session.limit ?? 1500}
        />
      </div>

      {/* Main Content */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column - Progress */}
        <div className="lg:col-span-1">
          <ProgressSteps
            currentStep={currentStep}
            discoveryComplete={events.some(e => e.type === 'discovery' && e.status === 'completed')}
            enrichmentCount={ledger.filter(e => e.status === 'committed').length}
            enrichmentTotal={enrichTotal}
          />
          
          <div className="mt-6">
            <CostBreakdown ledger={ledger} />
          </div>
        </div>

        {/* Right Column - Live Log */}
        <div className="lg:col-span-2">
          <LiveLog events={events} />

          {error && (
            <div role="alert" className="mt-6 bg-red-50 border border-red-200 rounded-lg p-4 text-sm text-red-800">
              {error}
            </div>
          )}

          {/* Workflow Controls */}
          <div className="mt-6 space-y-3">
            <label className="block bg-indigo-50 border border-indigo-200 rounded-lg p-4 mb-4">
              <span className="text-sm font-medium text-indigo-900">Research query</span>
              <input
                className="mt-1 w-full rounded border border-indigo-200 bg-white px-3 py-2 text-sm text-gray-900"
                value={researchQuery}
                onChange={(e) => setResearchQuery(e.target.value)}
                placeholder="No query could be read from the file. Type one here."
                disabled={currentStep !== 'discovery' || discovering}
              />
            </label>

            {currentStep === 'discovery' && (
              <Button
                size="lg"
                className="w-full"
                onClick={handleStartDiscovery}
                loading={discovering}
                disabled={discovering || !researchQuery.trim()}
              >
                {discovering ? 'Discovering Papers...' : 'Start Discovery'}
              </Button>
            )}

            {currentStep === 'synthesis' && !synthesizing && !enriching && (
              <Button size="lg" className="w-full" onClick={handleSynthesis}>
                Try the report again
              </Button>
            )}

            {articles.length > 0 && (
              <div className="bg-white rounded-lg shadow-sm p-4">
                <h3 className="font-semibold text-gray-900 mb-2">Discovered Papers</h3>
                <div className="text-sm text-gray-600 space-y-1">
                  {articles.slice(0, 5).map((article, i) => (
                    <div key={i} className="flex justify-between">
                      <span className="truncate">{article.title}</span>
                      <span className="text-xs text-gray-500 ml-2">Score: {(article.score * 100).toFixed(0)}%</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {session.status === 'completed' && (
              <Button
                size="lg"
                className="w-full"
                onClick={() => window.location.href = `/session/${id}/report`}
              >
                View Report
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
