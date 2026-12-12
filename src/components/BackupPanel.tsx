import React, { useState } from 'react';
import { Cloud, CheckCircle, AlertCircle, Download, Upload, Trash2 } from 'lucide-react';
import { BackupService } from '../services/api';
import { WipeDataModal } from './WipeDataModal';

/** Whole-database backup, restore and selective data wipe. Head office only. */
export const BackupPanel: React.FC<{ onChanged?: () => void }> = ({ onChanged }) => {
  const [exportingBackup, setExportingBackup] = useState(false);
  const [importingBackup, setImportingBackup] = useState(false);
  const [backupSuccess, setBackupSuccess] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [wipeOpen, setWipeOpen] = useState(false);
  const loadData = async () => { onChanged?.(); };

  const handleExportBackup = async () => {
    try {
      setExportingBackup(true);
      setBackupError(null);
      const data = await BackupService.exportData();
      const counts = data.counts || {};
      setBackupSuccess(
        `Backup downloaded! Snapshot contains: ${counts.orders || 0} orders, ${counts.products || 0} products, ${counts.customers || 0} customers.`
      );
      setTimeout(() => setBackupSuccess(null), 8000);
    } catch (err: any) {
      setBackupError('Failed to export backup: ' + (err.message || 'Unknown error'));
    } finally {
      setExportingBackup(false);
    }
  };

  const handleImportFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      setImportingBackup(true);
      setBackupError(null);
      const text = await file.text();
      const json = JSON.parse(text);

      const res = await BackupService.importData(json);
      const counts = res.importedCounts || {};
      setBackupSuccess(
        `Cloud backup restored into local database! Ingested ${counts.orders || 0} orders, ${counts.products || 0} products, ${counts.customers || 0} customers, ${counts.lorries || 0} lorries.`
      );
      setTimeout(() => setBackupSuccess(null), 8000);
      await loadData();
    } catch (err: any) {
      console.error('Import failed', err);
      setBackupError('Failed to import backup: ' + (err.response?.data?.error || err.message || 'Invalid JSON file'));
    } finally {
      setImportingBackup(false);
      if (e.target) e.target.value = '';
    }
  };

  return (
    <>
      {/* SECTION: CLOUD BACKUP & OFFLINE DATA MIGRATION BRIDGE */}
      <div className="bg-white border border-slate-200/80 rounded-3xl p-5 sm:p-7 shadow-2xs space-y-5">
        <div className="border-b border-slate-100 pb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              <Cloud className="w-5 h-5 text-blue-600" />
              Cloud Backup & Offline Data Migration
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Export live sales and inventory data from Railway PostgreSQL and restore it into your offline desktop software (.exe).
            </p>
          </div>
          <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-blue-50 text-blue-700 border border-blue-200 self-start sm:self-auto font-mono">
            Zero-Loss Migration Bridge
          </span>
        </div>

        {backupSuccess && (
          <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl flex items-center gap-2.5 text-emerald-800 text-xs font-semibold animate-fadeIn">
            <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{backupSuccess}</span>
          </div>
        )}

        {backupError && (
          <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-2xl flex items-center gap-2.5 text-rose-800 text-xs font-semibold animate-fadeIn">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{backupError}</span>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Export Card */}
          <div className="p-5 rounded-2xl border border-slate-200 bg-slate-50/60 flex flex-col justify-between space-y-4">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <Download className="w-4 h-4 text-blue-600" />
                <h3 className="font-bold text-sm text-slate-900">1. Download Cloud Backup</h3>
              </div>
              <p className="text-xs text-slate-500">
                Exports all database records (Products, Customers, Bills, Lorry Loadings, Payments, Users, Expenses) into a portable JSON backup file.
              </p>
            </div>

            <button
              type="button"
              onClick={handleExportBackup}
              disabled={exportingBackup}
              className="w-full py-2.5 px-4 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-bold text-xs rounded-xl shadow-xs flex items-center justify-center gap-2 transition"
            >
              <Download className="w-4 h-4" />
              <span>{exportingBackup ? 'Exporting Snapshot...' : 'Download Full Backup (.json)'}</span>
            </button>
          </div>

          {/* Import Card */}
          <div className="p-5 rounded-2xl border border-slate-200 bg-slate-50/60 flex flex-col justify-between space-y-4">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <Upload className="w-4 h-4 text-emerald-600" />
                <h3 className="font-bold text-sm text-slate-900">2. Restore / Ingest into Offline Software</h3>
              </div>
              <p className="text-xs text-slate-500">
                Upload your Railway backup JSON file to populate or synchronize your offline desktop SQLite database with zero data loss.
              </p>
            </div>

            <label className="w-full py-2.5 px-4 bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 font-bold text-xs rounded-xl shadow-2xs flex items-center justify-center gap-2 cursor-pointer transition">
              <Upload className="w-4 h-4 text-emerald-600" />
              <span>{importingBackup ? 'Restoring Database...' : 'Select Backup File to Ingest'}</span>
              <input
                type="file"
                accept=".json"
                disabled={importingBackup}
                onChange={handleImportFileChange}
                className="hidden"
              />
            </label>
          </div>
        </div>

        {/* Wipe data (choose what) */}
        <div className="pt-3 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <span className="text-xs font-bold text-slate-800 block">Wipe Data</span>
            <span className="text-[11px] text-slate-400">Remove real or demo data. Tick what goes: customers, stock, reps, lorries, sales &amp; bills, or all. For every branch or one branch.</span>
          </div>
          <button
            type="button"
            onClick={() => setWipeOpen(true)}
            disabled={importingBackup}
            className="py-2 px-3.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold rounded-xl flex items-center gap-1.5 transition shrink-0 self-start sm:self-auto cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5 text-rose-600" />
            <span>Wipe Data…</span>
          </button>
        </div>
      </div>

      {wipeOpen && (
        <WipeDataModal
          onClose={() => setWipeOpen(false)}
          onDone={summary => {
            setWipeOpen(false);
            setBackupError(null);
            setBackupSuccess(summary);
            setTimeout(() => setBackupSuccess(null), 15000);
            loadData();
          }}
        />
      )}
    </>
  );
};
