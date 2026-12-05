// Pipeline: every candidate as a card in a column per stage. Tap a card to see details and change stage.
App.register({
  id: "pipeline",
  title: "Pipeline",
  icon: "🗂️",
  async render(root, data) {
    const { h } = App;
    root.append(App.header("Pipeline", "Every candidate by hiring stage. Tap a card to see details and move them."));

    let candidates;
    try {
      candidates = await App.api.listCandidates();
    } catch (err) {
      root.append(App.notice(err.message + " (Go to Settings.)", "red"));
      return;
    }

    let selectedId = null;
    const roleTitle = (c) => (App.opening(c.openingId) || {}).title || c.openingId;

    // ---- Filters ----
    const roleSelect = h("select", { onchange: drawBoard },
      h("option", { value: "" }, "All roles"),
      data.openings.map((o) => h("option", { value: o.id }, o.title)));
    const search = h("input", { type: "search", placeholder: "Type a name…", oninput: drawBoard });
    const countLine = h("p", { class: "muted", style: { margin: "0 0 12px" } });

    // width 0 + min-width 100%: the board scrolls sideways by itself instead of widening the page on phones
    const board = h("div", { class: "board", style: { width: "0", minWidth: "100%" } });
    const details = h("div", {});

    root.append(
      h("div", { class: "card", style: { marginBottom: "16px" } },
        h("div", { class: "row" },
          h("div", { class: "field" }, h("label", {}, "Role"), roleSelect),
          h("div", { class: "field" }, h("label", {}, "Search by name"), search))),
      countLine, board, details
    );

    // ---- Board ----
    function drawBoard() {
      const role = roleSelect.value;
      const q = search.value.trim().toLowerCase();
      const shown = candidates.filter((c) =>
        (!role || c.openingId === role) && (!q || (c.name || "").toLowerCase().includes(q)));
      countLine.textContent = `Showing ${shown.length} of ${candidates.length} candidates`;

      board.replaceChildren(...App.STAGES.map((stage) => {
        const inStage = shown.filter((c) => c.stage === stage);
        return h("div", { class: "column" },
          h("div", { class: "column-head" }, App.stageBadge(stage), h("strong", {}, inStage.length)),
          inStage.length ? inStage.map(card) : h("p", { class: "muted", style: { fontSize: "12px" } }, "No one here"));
      }));
    }

    function card(c) {
      return h("div", { class: "cand" + (c.id === selectedId ? " selected" : ""), onclick: () => select(c.id) },
        h("strong", {}, c.name),
        h("div", { class: "muted" }, roleTitle(c)),
        h("div", { class: "muted" }, `${c.experienceYears} yrs · ${App.date(c.appliedOn)}`),
        h("div", {}, c.cv ? "📄 " : "", c.recording ? "🎙️" : ""));
    }

    // ---- Details panel ----
    async function select(id) {
      selectedId = id;
      drawBoard();
      const c = candidates.find((x) => x.id === id);
      if (!c) return details.replaceChildren();

      const [cvUrl, audioUrl] = await Promise.all([
        App.api.fileUrl(c.cv).catch(() => null),
        App.api.fileUrl(c.recording).catch(() => null),
      ]);
      if (selectedId !== id) return; // another card was tapped meanwhile

      const secs = c.recording && c.recording.seconds;
      const length = secs ? ` (${Math.floor(secs / 60)}:${String(Math.round(secs % 60)).padStart(2, "0")})` : "";

      const stageSelect = h("select", {}, App.STAGES.map((s) => h("option", { value: s, selected: s === c.stage }, s)));
      const status = h("div", { style: { marginTop: "10px" } });
      const saveBtn = h("button", { class: "primary", onclick: async () => {
        saveBtn.disabled = true;
        status.replaceChildren();
        try {
          await App.api.updateCandidate(c.id, { stage: stageSelect.value });
          c.stage = stageSelect.value;
          drawBoard();
          status.replaceChildren(App.notice(`Saved: ${c.name} is now in "${c.stage}".`, "green"));
        } catch (err) {
          status.replaceChildren(App.notice(err.message, "red"));
        }
        saveBtn.disabled = false;
      } }, "Save");

      details.replaceChildren(
        h("div", { class: "card" },
          h("h2", {}, c.name, " ", App.stageBadge(c.stage)),
          h("p", { class: "muted" }, `${roleTitle(c)} · applied ${App.date(c.appliedOn)}`),
          h("div", { class: "grid", style: { gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))" } },
            h("div", {},
              h("h3", {}, "Contact"),
              h("dl", { class: "kv" },
                h("dt", {}, "Email"), h("dd", {}, c.email ? h("a", { href: "mailto:" + c.email }, c.email) : "—"),
                h("dt", {}, "Phone"), h("dd", {}, c.phone ? h("a", { href: "tel:" + c.phone }, c.phone) : "—")),
              h("h3", {}, "Background"),
              h("dl", { class: "kv" },
                h("dt", {}, "Qualification"), h("dd", {}, c.qualification || "—"),
                h("dt", {}, "B.Ed"), h("dd", {}, c.bEd ? "Yes" : "No"),
                h("dt", {}, "Current school"), h("dd", {}, c.currentSchool || "—"),
                h("dt", {}, "Experience"), h("dd", {}, `${c.experienceYears} years`),
                h("dt", {}, "Heard via"), h("dd", {}, c.source || "—"))),
            h("div", {},
              h("h3", {}, "CV"),
              cvUrl ? h("a", { class: "btn", href: cvUrl, target: "_blank", rel: "noopener" }, "📄 Open CV") : h("p", { class: "muted" }, "No CV uploaded"),
              h("h3", {}, "Intro recording" + length),
              audioUrl ? h("audio", { controls: true, src: audioUrl, preload: "none", style: { width: "100%" } }) : h("p", { class: "muted" }, "No recording"),
              h("h3", {}, "Change stage"),
              h("div", { class: "row", style: { alignItems: "center" } }, stageSelect, saveBtn),
              status)),
          h("h3", {}, "Transcript"),
          c.transcript ? h("pre", { class: "ai" }, c.transcript) : h("p", { class: "muted" }, "No transcript"),
          h("h3", {}, "About me"),
          c.aboutMe ? h("pre", { class: "ai" }, c.aboutMe) : h("p", { class: "muted" }, "Nothing written")
        )
      );
      details.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    drawBoard();
  },
});
