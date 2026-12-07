import { useState } from "react";
import {
  AlertTriangle,
  Cloud,
  CloudOff,
  HardDrive,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { api } from "@/api";
import { useAuth } from "@/auth";
import { useSyncStatus } from "@/hooks/use-sync-status";
import { hostedBaseUrl, isTauriShell } from "@/lib/api-base";
import { deviceSyncEnabled } from "@/lib/server-config";
import { supabase } from "@/lib/supabase";
import { httpLocalSyncApi } from "@/lib/sync/local-api";
import { wipeHostedPractice } from "@/lib/sync/hosted";
import { toast } from "@/components/ui/toast";
import { ServerConnectionCard } from "./server-connection-card";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AccountStep } from "./account-step";
import { SyncStatusBadge } from "./sync-status";

/**
 * Settings → Account. Optional by design: offline-only installs see an
 * explanation, never a blocker.
 */
export function AccountPanel() {
  const auth = useAuth();
  const status = useSyncStatus();
  const deviceSync = deviceSyncEnabled();
  // Hosted deployment: the practice lives in the server's database, so there is
  // no device copy — the "this device" wording would describe something that
  // does not exist here.
  const hosted = !deviceSync;
  // A paired desktop install keeps a device copy, but its practice records also
  // live on the hosted server — deleting the practice has to reach both.
  const pairedHosted = !hosted && isTauriShell() && hostedBaseUrl() !== "";
  const [form, setForm] = useState<"signup" | "signin" | null>(null);
  const [signOutRemoveOpen, setSignOutRemoveOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [removeLocalOnDelete, setRemoveLocalOnDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!auth.cloudAvailable) {
    return (
      <div className="space-y-4">
        {/* An offline install can still join a hosted practice: point it at the
            web app and sign in there with the same account. This has to be
            reachable without a cloud account, or a doctor whose build has no
            Supabase configuration could never get to web sign-in. */}
        <ServerConnectionCard />
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CloudOff className="h-4 w-4" /> Cloud account
            </CardTitle>
            <p className="text-sm text-muted-foreground">
              This build has no Supabase configuration, so device sync is unavailable.
              Dental Canvas keeps running fully offline on this device — or connect a
              hosted practice above to work in the browser app's data.
            </p>
          </CardHeader>
          <CardContent>
            <p className="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              A clinic administrator can set <code>VITE_SUPABASE_URL</code> and{" "}
              <code>VITE_SUPABASE_ANON_KEY</code> before building to enable optional
              accounts. See the README.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (auth.status === "loading") {
    return (
      <Card>
        <CardContent className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Checking your account…
        </CardContent>
      </Card>
    );
  }

  // ── Signed out ───────────────────────────────────────────────────
  if (!auth.user) {
    return (
      <div className="space-y-4">
        {/* Offered before sign-in too: an offline app joins the hosted web
            practice here, then signs in with that practice's account. */}
        <ServerConnectionCard />
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CloudOff className="h-4 w-4" /> Offline mode
            </CardTitle>
            <p className="text-sm text-muted-foreground">
              Your data lives only on this device right now. Create an account or sign in
              to back it up and sync it to your other devices. Everything keeps working
              while you're offline.
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <SyncStatusBadge status={status} />
              {auth.accountMode === "offline" && (
                <span className="text-xs text-muted-foreground">
                  You chose offline-only during setup.
                </span>
              )}
            </div>

            {form ? (
              <div className="rounded-lg border bg-card p-4">
                <div className="mb-3 flex items-center justify-between">
                  <span className="text-sm font-medium">
                    {form === "signup" ? "Create an account" : "Sign in"}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setForm(null)}
                  >
                    Cancel
                  </Button>
                </div>
                <AccountStep
                  showSkip={false}
                  initialMode={form}
                  onDone={() => setForm(null)}
                />
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => setForm("signup")}>
                  <Cloud className="h-4 w-4" /> Sign up
                </Button>
                <Button variant="outline" onClick={() => setForm("signin")}>
                  Sign in
                </Button>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <HardDrive className="h-4 w-4" /> This device
            </CardTitle>
            <p className="text-sm text-muted-foreground">
              Local data is kept until you explicitly remove it. Signing out or staying
              offline never deletes patients or appointments.
            </p>
          </CardHeader>
        </Card>
      </div>
    );
  }

  // ── Signed in ────────────────────────────────────────────────────
  async function syncNow() {
    const next = await auth.syncNow();
    if (!next) return;
    if (next.phase === "error") toast.error(next.error ?? "Sync failed — it will retry.");
    else toast.success("Sync finished");
  }

  async function signOut() {
    setBusy(true);
    setError(null);
    try {
      await auth.signOut();
      setForm(null);
      toast.success("Signed out. Your data stays on this device.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function signOutAndRemoveLocal() {
    if (confirmText.trim().toUpperCase() !== "DELETE") return;
    setBusy(true);
    setError(null);
    try {
      // Stop sync first, then clear the store — otherwise an in-flight pull
      // could re-insert rows after the wipe.
      await auth.signOut();
      await httpLocalSyncApi.wipe();
      setSignOutRemoveOpen(false);
      toast.success("Local data removed from this device.");
      window.location.reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteAccount() {
    if (confirmText.trim().toUpperCase() !== "DELETE") return;
    setBusy(true);
    setError(null);
    try {
      if (hosted || pairedHosted) {
        // Delete the practice's records first: removing only the sign-in would
        // leave them stranded in the server database with nobody able to reach
        // them. If the account provider then refuses, the records are still
        // gone — say so plainly instead of reporting a failed deletion.
        if (pairedHosted) {
          if (!supabase) throw new Error("Sign in again before deleting the practice.");
          await wipeHostedPractice({ baseUrl: hostedBaseUrl(), client: supabase });
        } else {
          await api("POST", "/api/practice/wipe", { confirm: "DELETE" });
        }
        try {
          await auth.deleteAccount(pairedHosted ? removeLocalOnDelete : false);
          toast.success("Your practice records and sign-in were deleted.");
        } catch {
          await auth.signOut().catch(() => undefined);
          toast.info("Practice records deleted. Your sign-in was kept.");
        }
        setDeleteOpen(false);
        window.location.reload();
        return;
      }
      await auth.deleteAccount(removeLocalOnDelete);
      setDeleteOpen(false);
      toast.success("Your cloud account and data were deleted.");
      if (!removeLocalOnDelete) setConfirmText("");
      else window.location.reload();
    } catch (err) {
      setError(auth.accountError ?? (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Pointing an install at another server is a desktop/offline concern: in
          the hosted web app the browser already talks to its own deployment. */}
      {!hosted && <ServerConnectionCard />}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Cloud className="h-4 w-4" /> Cloud account
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            {hosted
              ? "Your practice data is stored in this clinic's database on the server, so every device that signs in sees the same patients, appointments and records."
              : "Your data is synced with your practice's cloud database — the same records the web app shows — and across the devices you sign in on. This device stays fully usable offline."}
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <p className="text-xs uppercase tracking-wide text-muted-foreground">Email</p>
              <p className="truncate font-medium">{auth.user.email ?? "—"}</p>
            </div>
            {deviceSync && (
              <div>
                <p className="text-xs uppercase tracking-wide text-muted-foreground">
                  Last sync
                </p>
                <p className="font-medium">
                  {status.lastSyncAt
                    ? new Date(status.lastSyncAt).toLocaleString()
                    : "Not yet synced on this device"}
                </p>
              </div>
            )}
          </div>

          {deviceSync && (
            <div className="flex flex-wrap items-center gap-2">
              <SyncStatusBadge status={status} />
              {status.pending > 0 && (
                <span className="text-xs text-muted-foreground">
                  {status.pending} {status.pending === 1 ? "change" : "changes"} waiting to
                  upload
                </span>
              )}
            </div>
          )}

          {deviceSync && status.phase === "error" && status.error && (
            <p
              role="alert"
              className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-200"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              {status.error}
            </p>
          )}

          {error && (
            <p
              role="alert"
              className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-200"
            >
              {error}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            {deviceSync && (
              <Button
                onClick={() => void syncNow()}
                disabled={busy || status.phase === "syncing"}
              >
                <RefreshCw
                  className={`h-4 w-4 ${status.phase === "syncing" ? "animate-spin" : ""}`}
                />
                Sync now
              </Button>
            )}
            <Button variant="outline" onClick={() => void signOut()} disabled={busy}>
              <LogOut className="h-4 w-4" /> Sign out
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {hosted
              ? "Signing out ends this browser session only — the clinic's records stay on the server."
              : "Signing out keeps every local patient and appointment on this device."}
          </p>
        </CardContent>
      </Card>

      {deviceSync && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <HardDrive className="h-4 w-4" /> This device
            </CardTitle>
            <p className="text-sm text-muted-foreground">
              Removing local data deletes this device's copy only. Your cloud backup stays
              available if you sign in again.
            </p>
          </CardHeader>
          <CardContent>
            <Button
              variant="outline"
              className="border-rose-300 text-rose-700 hover:bg-rose-50 dark:border-rose-800 dark:text-rose-300 dark:hover:bg-rose-950/40"
              onClick={() => {
                setConfirmText("");
                setSignOutRemoveOpen(true);
              }}
              disabled={busy}
            >
              <Trash2 className="h-4 w-4" /> Sign out and remove local data…
            </Button>
          </CardContent>
        </Card>
      )}

      <Card className="border-rose-200 dark:border-rose-900">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-rose-700 dark:text-rose-300">
            <ShieldAlert className="h-4 w-4" />
            {hosted || pairedHosted ? "Delete practice and account" : "Delete cloud account"}
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            {hosted || pairedHosted
              ? "Permanently deletes every record stored for this practice on the server (patients, appointments, billing, prescriptions) and then your sign-in. This cannot be undone."
              : "Permanently deletes your Supabase account and every synced row (patients, appointments, billing, prescriptions). This cannot be undone."}
          </p>
        </CardHeader>
        <CardContent>
          <Button
            variant="destructive"
            onClick={() => {
              setConfirmText("");
              setRemoveLocalOnDelete(false);
              setDeleteOpen(true);
            }}
            disabled={busy}
          >
            <Trash2 className="h-4 w-4" />
            {hosted ? "Delete all practice data and account…" : "Delete my cloud account and data…"}
          </Button>
        </CardContent>
      </Card>

      {/* Sign out + remove local data */}
      <Dialog open={signOutRemoveOpen} onOpenChange={setSignOutRemoveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Sign out and remove local data?</DialogTitle>
            <DialogDescription>
              This deletes this device's patients, appointments, billing and clinical
              records. Your cloud backup is kept. Type DELETE to confirm.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="confirm-remove-local">Type DELETE</Label>
            <Input
              id="confirm-remove-local"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              autoFocus
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setSignOutRemoveOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={busy || confirmText.trim().toUpperCase() !== "DELETE"}
              onClick={() => void signOutAndRemoveLocal()}
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
              Remove local data
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete cloud account */}
      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete your cloud account and data?</DialogTitle>
            <DialogDescription>
              {hosted || pairedHosted
                ? "Every patient, appointment, billing and clinical record for this practice is deleted from the server, then your sign-in is removed. This cannot be undone. Type DELETE to confirm."
                : "Your Supabase account and all synced practice data are permanently deleted. This cannot be undone. Type DELETE to confirm."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="confirm-delete-account">Type DELETE</Label>
            <Input
              id="confirm-delete-account"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              autoFocus
            />
            {!hosted && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 accent-[var(--primary)]"
                  checked={removeLocalOnDelete}
                  onChange={(e) => setRemoveLocalOnDelete(e.target.checked)}
                />
                <span>
                  Also remove data from this device
                  <span className="block text-xs text-muted-foreground">
                    Leave unchecked to keep your local records.
                  </span>
                </span>
              </label>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={busy || confirmText.trim().toUpperCase() !== "DELETE"}
              onClick={() => void deleteAccount()}
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
              Delete cloud account
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
