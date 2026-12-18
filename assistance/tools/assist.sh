#!/usr/bin/env bash
# CLI universelle d'assistance IA externe (pi.dev, Gemini CLI, Claude Code, Codex, Cursor, Antigravity…).
# Permet de diagnostiquer l'usine, créer des tickets délégués aux ouvriers OU pris en charge par l'IA,
# travailler dans un worktree isolé, puis vérifier et fusionner proprement via l'API HTTP de l'usine.
set -euo pipefail

cd "$(dirname "$0")/.."
common=$(git rev-parse --path-format=absolute --git-common-dir)
export FACTORY_PROJECT_DIR="$(dirname "$common")"
if [[ -z ${USINE_URL:-} && -s "$common/factory-url" ]]; then
  export USINE_URL="$(cat "$common/factory-url")"
fi
if [[ -z ${USINE_URL:-} && -n ${FACTORY_PORT:-${USINE_PORT:-}} ]]; then
  export USINE_URL="http://127.0.0.1:${FACTORY_PORT:-$USINE_PORT}"
fi
CMD="${1:-help}"
if [ $# -gt 0 ]; then shift; fi

usage() {
  cat <<'EOF'
Usage : tools/assist.sh <commande> [options]   (variable USINE_URL, sinon adresse publiée par la factory)

Commandes :
  status [--json]                     État synthétique : tickets bloqués, échecs, en cours, perfs
  guide                               Affiche le guide Markdown généré par l'usine
  ticket <ID> [--json]                Détail complet d'un ticket (runs, dernier diff, worktree)
  create --title "..." [options]      Crée un ticket et l'assigne selon la difficulté :
     --assign self|worker|draft       self (IA externe + worktree) | worker (ouvrier, défaut) | draft (pilote)
     --agent <nom>                    Nom de l'IA (ex. claude-code, gemini, pi, codex)
     --type <type>                    correctif (défaut), code, integration, contrat, architecture…
     --priority 1|2|3                 1 haute, 2 normale (défaut), 3 basse
     --milestone <J>                  Jalon cible (défaut : jalon courant)
     --files "a.gd,b.gd"              Fichiers autorisés (obligatoire pour --assign worker)
     --depends "T-0001,T-0002"        Dépendances éventuelles
     --labels "label1,label2"         Labels (assist-ia ajouté automatiquement)
     --body "..." | --body-file F     Corps Markdown complet (sinon modèle par défaut)
     --no-worktree                    Ne pas préparer de worktree (avec --assign self)
  claim <ID> [options]                Prend la main sur un ticket existant (bloqué, prêt…)
     --agent <nom>                    Identifiant de l'IA (pose assignee: externe:<nom>)
     --fresh                          Repart d'un worktree neuf depuis main (sinon garde la branche)
     --stop-worker                    Arrête un run ouvrier en cours sur ce ticket
     --no-worktree                    Ne pas préparer de worktree
     --note "..."                     Note ajoutée au journal du ticket
  complete <ID> [options]             Vérifie (check.sh + smoke.sh), fusionne dans main et clôt le ticket
     --summary "..."                  Résumé pour le journal et le pilote
     --agent <nom>                    Nom de l'IA
     --direct                         Valide des changements déjà faits directement sur main
     --skip-check | --skip-smoke      Saute un contrôle (déconseillé)
     --no-notify                      Ne pas prévenir le pilote
  release <ID> [options]              Rend le ticket à l'usine
     --to worker|draft|blocked        Cible (défaut : worker)
     --reason "..."                   Raison enregistrée au journal
     --keep-worktree                  Conserve le worktree t/<ID>
     --agent <nom>                    Nom de l'IA
  comment <ID> "<texte>" [--agent X] [--notify-pilot]
  escalate <ID> [--note "..."]        Remonte un ticket bloqué au pilote de l'usine
  pilot "<message>"                   Envoie un message direct au pilote de l'usine
  pause | resume                      Met l'usine en pause ou la relance
EOF
}

if [ "$CMD" = "help" ] || [ "$CMD" = "--help" ] || [ "$CMD" = "-h" ]; then
  usage
  exit 0
fi

command -v node >/dev/null 2>&1 || { echo "Erreur : node est requis pour tools/assist.sh" >&2; exit 2; }

exec node - "$CMD" "$@" <<'NODE'
const base = (process.env.USINE_URL || "").replace(/\/+$/, "");
const [cmd, ...argv] = process.argv.slice(2);

function parseArgs(list) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = list[i + 1];
      if (next === undefined || next.startsWith("--")) flags[k] = true;
      else { flags[k] = next; i++; }
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

async function req(method, path, body) {
  const opts = { method, redirect: "error", headers: { "X-Factory-Project": encodeURIComponent(process.env.FACTORY_PROJECT_DIR) } };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`${base}${path}`, opts);
  } catch (e) {
    console.error(`Usine injoignable sur ${base} (${e.message}). Démarre l'usine ou exporte USINE_URL.`);
    process.exit(3);
  }
  const ct = res.headers.get("content-type") || "";
  const data = ct.includes("json") ? await res.json().catch(() => null) : await res.text();
  if (!res.ok) {
    const msg = (data && typeof data === "object" && data.error) ? data.error : typeof data === "string" ? data : `HTTP ${res.status}`;
    console.error(`Erreur ${res.status} : ${msg}`);
    process.exit(1);
  }
  return data;
}

const csv = (v) => (typeof v === "string" && v.trim() ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);

async function main() {
  if (!base) throw new Error("Ouvre le projet dans la factory ou définis USINE_URL.");
  const { realpathSync } = await import("node:fs");
  const { project } = await req("GET", "/api/state");
  if (!project?.dir || realpathSync(project.dir) !== realpathSync(process.env.FACTORY_PROJECT_DIR))
    throw new Error("Mauvaise factory ou mauvais projet actif sur " + base + ". Vérifie USINE_URL.");
  const { flags, pos } = parseArgs(argv);
  if (cmd === "status") {
    const d = await req("GET", "/api/assist/context");
    if (flags.json) { console.log(JSON.stringify(d, null, 2)); return; }
    console.log(`Projet : ${d.project.name} (${d.project.slug}) · phase=${d.project.phase} · jalon=${d.currentMilestone ?? "—"}`);
    console.log(`Dépôt  : ${d.project.dir} · branche=${d.project.branch} · sales=${d.project.dirtyFiles.length}`);
    console.log(`Usine  : paused=${d.factory.paused} · parallélisme=${d.factory.parallel} · actifs=${d.factory.activeRuns} · prêts=${d.readyCount} · modèle=${d.factory.modelOk ? "OK" : "KO"}`);
    console.log(`Bloqués (${d.blocked.length}) :`);
    for (const b of d.blocked) {
      const err = b.lastRun?.error ? ` — ${b.lastRun.error.slice(0, 120)}` : "";
      console.log(`  - ${b.id} [${b.type}] P${b.priority} (${b.attempts} ess.) ${b.title}${err}`);
    }
    if (d.external.length) {
      console.log(`Pris en charge IA externe (${d.external.length}) :`);
      for (const x of d.external) console.log(`  - ${x.id} (${x.assignee}, ${x.status}) ${x.title}${x.worktree ? ` · wt=${x.worktree}` : ""}`);
    }
    if (d.inProgress.length) {
      console.log(`Ouvriers en cours (${d.inProgress.length}) :`);
      for (const r of d.inProgress) console.log(`  - ${r.ticketId} (${r.runId}, phase ${r.phase}) files=[${r.files.join(", ")}]`);
    }
    return;
  }
  if (cmd === "guide") {
    console.log(await req("GET", "/api/assist/guide"));
    return;
  }
  if (cmd === "ticket") {
    const id = pos[0];
    if (!id) throw new Error("ID du ticket manquant");
    const d = await req("GET", `/api/assist/tickets/${encodeURIComponent(id)}`);
    if (flags.json) { console.log(JSON.stringify(d, null, 2)); return; }
    const t = d.ticket;
    console.log(`${t.id} · ${t.title}`);
    console.log(`statut=${t.status} · type=${t.type} · P${t.priority} · jalon=${t.milestone ?? "—"} · assigné=${t.assignee ?? "—"}`);
    console.log(`fichiers=[${t.files.join(", ")}] · bloquéPar=[${d.blockedBy.join(", ")}] · worktree=${d.worktree ?? "aucun"}`);
    console.log("\n--- Corps ---\n" + t.body);
    if (d.runs.length) {
      const r = d.runs[0];
      console.log(`\n--- Dernier run (${r.id} : ${r.status} en phase ${r.phase}) ---`);
      if (r.error) console.log(`Erreur : ${r.error}`);
      if (r.feedback) console.log(`Retour : ${r.feedback}`);
    }
    if (d.lastDiff) console.log("\n--- Dernier diff ---\n" + d.lastDiff);
    return;
  }
  if (cmd === "create") {
    const fs = await import("node:fs");
    if (!flags.title || flags.title === true) throw new Error("--title requis");
    let body = typeof flags.body === "string" ? flags.body : undefined;
    if (typeof flags["body-file"] === "string") body = fs.readFileSync(flags["body-file"], "utf8");
    const res = await req("POST", "/api/assist/tickets", {
      title: flags.title,
      assignTo: typeof flags.assign === "string" ? flags.assign : "worker",
      agent: typeof flags.agent === "string" ? flags.agent : undefined,
      type: typeof flags.type === "string" ? flags.type : "correctif",
      priority: flags.priority ? Number(flags.priority) : 2,
      milestone: typeof flags.milestone === "string" ? flags.milestone : undefined,
      files: csv(flags.files),
      depends: csv(flags.depends),
      labels: csv(flags.labels),
      body,
      prepareWorktree: !flags["no-worktree"],
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === "claim") {
    const id = pos[0];
    if (!id) throw new Error("ID du ticket manquant");
    const res = await req("POST", `/api/assist/tickets/${encodeURIComponent(id)}/claim`, {
      agent: typeof flags.agent === "string" ? flags.agent : undefined,
      fresh: !!flags.fresh,
      prepareWorktree: !flags["no-worktree"],
      stopWorker: !!flags["stop-worker"],
      note: typeof flags.note === "string" ? flags.note : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === "complete") {
    const id = pos[0];
    if (!id) throw new Error("ID du ticket manquant");
    const res = await req("POST", `/api/assist/tickets/${encodeURIComponent(id)}/complete`, {
      agent: typeof flags.agent === "string" ? flags.agent : undefined,
      summary: typeof flags.summary === "string" ? flags.summary : undefined,
      mode: flags.direct ? "direct" : undefined,
      skipCheck: !!flags["skip-check"],
      skipSmoke: !!flags["skip-smoke"],
      notifyPilot: !flags["no-notify"],
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === "release") {
    const id = pos[0];
    if (!id) throw new Error("ID du ticket manquant");
    const res = await req("POST", `/api/assist/tickets/${encodeURIComponent(id)}/release`, {
      to: typeof flags.to === "string" ? flags.to : "worker",
      reason: typeof flags.reason === "string" ? flags.reason : undefined,
      removeWorktree: !flags["keep-worktree"],
      agent: typeof flags.agent === "string" ? flags.agent : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === "comment") {
    const [id, text] = pos;
    if (!id || !text) throw new Error("Usage : comment <ID> \"<texte>\"");
    const res = await req("POST", `/api/assist/tickets/${encodeURIComponent(id)}/comment`, {
      text,
      agent: typeof flags.agent === "string" ? flags.agent : undefined,
      notifyPilot: !!flags["notify-pilot"],
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === "escalate") {
    const id = pos[0];
    if (!id) throw new Error("Usage : escalate <ID> [--note \"...\"]");
    const note = typeof flags.note === "string" && flags.note.trim() ? flags.note.trim() : undefined;
    console.log(JSON.stringify(await req("POST", `/api/tickets/${encodeURIComponent(id)}/action`, note ? { action: "pilote", note } : { action: "pilote" }), null, 2));
    return;
  }
  if (cmd === "pilot") {
    const text = pos.join(" ").trim();
    if (!text) throw new Error("Message au pilote manquant");
    console.log(JSON.stringify(await req("POST", "/api/pilot/message", { text }), null, 2));
    return;
  }
  if (cmd === "pause" || cmd === "resume") {
    console.log(JSON.stringify(await req("POST", `/api/factory/${cmd}`, {}), null, 2));
    return;
  }
  throw new Error(`Commande inconnue : ${cmd} (lance tools/assist.sh help)`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
NODE
