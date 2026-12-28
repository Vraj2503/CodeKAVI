"use client";

import { useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { supabase } from "@/lib/supabase";

export function DeleteAccount({ userId }: { userId: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function removeAccount() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { error } = await supabase.rpc("delete_own_account", { expected_user: userId });
      if (error) throw error;
    } catch {
      setError("Account deletion could not be confirmed. Please try again.");
      setBusy(false);
      return;
    }
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("codekavi-recall-" + userId + "-")) localStorage.removeItem(key);
      }
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith("codekavi-")) sessionStorage.removeItem(key);
      }
    } finally {
      try {
        await supabase.auth.signOut({ scope: "local" });
      } finally {
        window.location.replace("/");
      }
    }
  }

  return (
    <>
      <button className="db-delete-account" aria-haspopup="dialog" onClick={() => {
        setError("");
        dialog.current?.showModal();
      }}>
        <Trash2 size={15} aria-hidden /> Delete account
      </button>
      <dialog ref={dialog} className="db-confirm" aria-labelledby="account-delete-title"
        aria-describedby="account-delete-detail" onCancel={(event) => {
          if (busy) event.preventDefault();
        }}>
        <h2 id="account-delete-title">Delete your account?</h2>
        <p id="account-delete-detail">This permanently deletes your CodeKAVI account, saved analyses, chats, and recall cards.</p>
        {error && <p role="alert" className="db-err">{error}</p>}
        <div>
          <button type="button" className="db-sbtn" disabled={busy} onClick={() => dialog.current?.close()}>Cancel</button>
          <button type="button" className="db-btn" disabled={busy} onClick={removeAccount}>
            {busy ? "Deleting..." : "Delete account"}
          </button>
        </div>
      </dialog>
    </>
  );
}
