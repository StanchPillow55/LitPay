'use client';

import { FormEvent, useState } from 'react';
import { api } from '@/lib/api-client';
import { formatCents } from '@/lib/formatters';
import type { CostDashboard } from '@/types/api';

function Bars({ title, rows }: { title: string; rows: { label: string; cents: number; count: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.cents));
  return (
    <section className="bg-white rounded-lg shadow-sm p-6">
      <h2 className="text-lg font-semibold text-gray-900 mb-4">{title}</h2>
      {rows.length === 0 && <p className="text-sm text-gray-500">No spend yet</p>}
      <ul className="space-y-3">
        {rows.map((r) => (
          <li key={r.label}>
            <div className="flex justify-between text-sm text-gray-700">
              <span className="font-mono">{r.label}</span>
              <span>{formatCents(r.cents)} in {r.count} purchases</span>
            </div>
            <div className="mt-1 h-2 rounded bg-gray-100">
              <div className="h-2 rounded bg-indigo-600" style={{ width: `${(100 * r.cents) / max}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function DashboardPage() {
  const [token, setToken] = useState('');
  const [costs, setCosts] = useState<CostDashboard | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      setCosts(await api.getCosts(token));
    } catch (err: any) {
      const status = err.response?.status;
      setError(status === 401 ? 'Wrong admin token' : status === 404 ? 'ADMIN_TOKEN is not set on the server' : 'Could not load costs');
    }
  };

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 space-y-6">
      <h1 className="text-3xl font-bold text-gray-900">Costs</h1>
      <form onSubmit={load} className="flex gap-2">
        <input
          type="password"
          aria-label="Admin token"
          placeholder="Admin token"
          autoComplete="off"
          className="rounded border border-gray-300 px-3 py-2 text-sm text-gray-900"
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        <button className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white">Load</button>
      </form>
      {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
      {costs && (
        <>
          <p className="text-sm text-gray-500">Data as of {new Date(costs.refreshedAt).toLocaleTimeString()}</p>
          <Bars title="By provider" rows={costs.byProvider.map((r) => ({ label: r.provider, cents: r.totalCents, count: r.spendCount }))} />
          <Bars title="By session (top 20)" rows={costs.bySession.map((r) => ({ label: r.sessionId.slice(0, 8), cents: r.totalCents, count: r.spendCount }))} />
        </>
      )}
    </div>
  );
}
