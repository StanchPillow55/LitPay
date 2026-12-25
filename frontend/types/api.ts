export interface Session {
  id: string;
  userId?: string;
  createdAt: string;
  updatedAt: string;
  status: 'active' | 'completed' | 'failed';
  totalCostCents: number;
  budget?: { session: { limit: number; spent: number; remaining: number } };
}

export interface Article {
  doi: string;
  title: string;
  authors: string[];
  year: number;
  score: number;
  source: 'crossref' | 'openalex';
  is_oa: boolean;
  citations: number;
}

export interface LedgerEntry {
  id: string;
  sessionId: string;
  provider: 'x402' | 'stripe';
  amountCents: number;
  status: 'pending' | 'committed' | 'failed';
  metadata: {
    doi?: string;
    txHash?: string;
    blockNumber?: number;
    simulated?: boolean;
    delivered?: boolean;
    timestamp?: string;
  };
  createdAt: string;
}

export interface Report {
  id: string;
  markdown: string;
  citations: Citation[];
  decisionLog: string[];
}

export interface Citation {
  doi: string;
  title: string;
  cost: number;
  txHash: string;
}

export interface PolicyDecision {
  allow: boolean;
  remainingBudgetCents: number;
  reason?: string;
  reservationId?: string;
}

export interface BudgetInfo {
  dailyBudgetCents: number;
  dailySpentCents: number;
  remainingCents: number;
  sessionCapCents: number;
  perCallMaxCents: number;
}

export interface Artifact {
  id: string;
  sessionId: string;
  type: 'upload' | 'report' | 'receipt';
  s3Key: string | null;
  metadata: Record<string, any>;
  createdAt: string;
}

export interface ProgressEvent {
  type: 'discovery' | 'enrichment' | 'synthesis';
  status: 'started' | 'progress' | 'completed' | 'failed';
  message: string;
  metadata?: {
    doi?: string;
    cost?: number;
    txHash?: string;
    count?: number;
  };
  timestamp: string;
}

export interface EnrichResult {
  doi: string;
  success: boolean;
  error?: string;
  data?: any;
  cost: number;
  txHash?: string;
  provider: 'x402' | 'stripe';
}

export interface CostDashboard {
  refreshedAt: string;
  byProvider: { provider: string; spendCount: number; totalCents: number }[];
  bySession: { sessionId: string; spendCount: number; totalCents: number }[];
}
