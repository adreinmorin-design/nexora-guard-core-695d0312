import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Download, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { exportRecords } from "@/lib/nexora.functions";

// Mirrors EXPORT_DATASETS in audit-export.server.ts (server-only module).
type ExportDataset =
  | "audit"
  | "requests"
  | "findings"
  | "governance"
  | "executions"
  | "execution_events"
  | "checkpoints";

const DATASETS: Array<{ value: ExportDataset; label: string }> = [
  { value: "audit", label: "Audit log" },
  { value: "requests", label: "Requests" },
  { value: "findings", label: "Security findings" },
  { value: "governance", label: "Governance decisions (hash chain)" },
  { value: "executions", label: "Governed executions" },
  { value: "execution_events", label: "Execution stage events" },
  { value: "checkpoints", label: "Signed audit checkpoints" },
];

const day = (offset: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

const nextDay = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

const field = "w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm";

/**
 * Downloads a tenant-scoped export. Authorization, tenant, range and row-cap
 * rules are enforced by the exportRecords server function, not here.
 */
export function ExportRecords({ defaultDataset }: { defaultDataset: ExportDataset }) {
  const run = useServerFn(exportRecords);
  const [open, setOpen] = useState(false);
  const [dataset, setDataset] = useState<ExportDataset>(defaultDataset);
  const [from, setFrom] = useState(day(-6));
  const [to, setTo] = useState(day(0));
  const [format, setFormat] = useState<"csv" | "json">("csv");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function download() {
    setPending(true);
    setError(null);
    setDone(null);
    try {
      // The UI "to" date is inclusive; the server range is [from, to).
      const result = await run({ data: { dataset, from, to: nextDay(to), format } });
      const url = URL.createObjectURL(new Blob([result.body], { type: result.contentType }));
      const link = document.createElement("a");
      link.href = url;
      link.download = result.fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setDone(`${result.rowCount.toLocaleString()} records exported to ${result.fileName}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Export failed. No records were changed.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Download className="size-4" />
        Export
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Export records</DialogTitle>
            <DialogDescription>
              Read-only export for your organization. Up to 31 days and 50,000 records per file;
              dates are UTC. Each export is recorded in the audit log. Administrator role required.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 text-sm">
            <label className="grid gap-1">
              <span className="label-caps">Dataset</span>
              <select
                className={field}
                value={dataset}
                onChange={(e) => setDataset(e.target.value as ExportDataset)}
              >
                {DATASETS.map((d) => (
                  <option key={d.value} value={d.value}>
                    {d.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="grid gap-1">
                <span className="label-caps">From (UTC)</span>
                <input
                  type="date"
                  className={field}
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                />
              </label>
              <label className="grid gap-1">
                <span className="label-caps">To (UTC, inclusive)</span>
                <input
                  type="date"
                  className={field}
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                />
              </label>
            </div>
            <label className="grid gap-1">
              <span className="label-caps">Format</span>
              <select
                className={field}
                value={format}
                onChange={(e) => setFormat(e.target.value as "csv" | "json")}
              >
                <option value="csv">CSV</option>
                <option value="json">JSON (NDJSON, one record per line)</option>
              </select>
            </label>
            <div aria-live="polite">
              {error && (
                <p role="alert" className="text-critical">
                  {error}
                </p>
              )}
              {done && <p className="text-muted-foreground">{done}</p>}
            </div>
            <div className="flex justify-end">
              <Button onClick={download} disabled={pending || !from || !to}>
                {pending ? (
                  <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
                ) : (
                  <Download className="size-4" />
                )}
                {pending ? "Exporting…" : "Download"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
