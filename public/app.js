const form = document.querySelector("#assessmentForm");
const resultsContent = document.querySelector("#resultsContent");
const urgencyChip = document.querySelector("#urgencyChip");
const modelPill = document.querySelector("#modelPill");
const severityInput = document.querySelector("#severityInput");
const severityValue = document.querySelector("#severityValue");
const demoButton = document.querySelector("#demoButton");

severityInput.addEventListener("input", () => {
  severityValue.textContent = severityInput.value;
});

form.addEventListener("reset", () => {
  window.setTimeout(() => {
    severityValue.textContent = severityInput.value;
    urgencyChip.className = "urgency-chip neutral";
    urgencyChip.textContent = "Waiting";
    modelPill.textContent = "Local safety engine";
    renderEmptyState();
  }, 0);
});

demoButton.addEventListener("click", () => {
  const values = {
    age: "42",
    sex: "Female",
    pregnancy: "Not pregnant",
    symptoms: "Fever, sore throat, dry cough, body aches, mild headache. No chest pain or breathing trouble.",
    duration: "2 days",
    severity: "5",
    temperature: "100.8 F",
    heartRate: "88",
    bloodPressure: "126/82",
    glucose: "",
    oxygen: "98",
    currentMedicines: "Daily cetirizine for allergies",
    allergies: "Penicillin allergy",
    chronicConditions: "Seasonal allergies",
    dietPreference: "Mostly vegetarian",
    goals: "Recover and maintain energy"
  };

  for (const [key, value] of Object.entries(values)) {
    const field = form.elements[key];
    if (field) {
      field.value = value;
    }
  }
  severityValue.textContent = values.severity;
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submitButton = form.querySelector("button[type='submit']");
  submitButton.disabled = true;
  renderLoading();

  try {
    const payload = Object.fromEntries(new FormData(form).entries());
    const response = await fetch("/api/assess", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      throw new Error(`Assessment failed with status ${response.status}`);
    }

    const assessment = await response.json();
    renderAssessment(assessment);
  } catch (error) {
    renderError(error);
  } finally {
    submitButton.disabled = false;
  }
});

function renderEmptyState() {
  resultsContent.className = "results-content empty-state";
  resultsContent.innerHTML = `
    <h3>No assessment yet</h3>
    <p>Enter symptoms, vitals, medicines, allergies, and diet context to generate a safety-first assessment.</p>
    <div class="empty-grid">
      <span>Emergency triage</span>
      <span>Possible conditions</span>
      <span>Medicine cautions</span>
      <span>Food and diet</span>
    </div>
  `;
}

function renderLoading() {
  urgencyChip.className = "urgency-chip neutral";
  urgencyChip.textContent = "Analyzing";
  resultsContent.className = "results-content loading";
  resultsContent.innerHTML = `
    <div>
      <p class="eyebrow">Assessment running</p>
      <h3>Checking red flags and clinical patterns</h3>
    </div>
    <div class="loading-bar" aria-hidden="true"></div>
    <p class="meta-line">The app applies a local safety floor even when an LLM is configured.</p>
  `;
}

function renderAssessment(assessment) {
  const urgency = assessment.urgency || "routine";
  urgencyChip.className = `urgency-chip ${urgency}`;
  urgencyChip.textContent = urgencyLabel(urgency);
  modelPill.textContent = modelLabel(assessment.meta);

  const hasRedFlags = Array.isArray(assessment.redFlags) && assessment.redFlags.length > 0;
  resultsContent.className = "results-content";
  resultsContent.innerHTML = `
    <div class="summary-box">
      <p>${escapeHtml(assessment.summary || "Assessment generated.")}</p>
    </div>

    ${hasRedFlags ? `
      <div class="red-box">
        <p><strong>Red flags:</strong></p>
        ${renderList(assessment.redFlags)}
      </div>
    ` : ""}

    <div class="tab-list" role="tablist" aria-label="Assessment sections">
      <button class="tab-button active" type="button" data-tab="conditions">Conditions</button>
      <button class="tab-button" type="button" data-tab="medicine">Medicine</button>
      <button class="tab-button" type="button" data-tab="diet">Food & Diet</button>
      <button class="tab-button" type="button" data-tab="care">Care Plan</button>
    </div>

    <div class="tab-panel active" data-panel="conditions">
      <div class="condition-list">
        ${(assessment.possibleConditions || []).map(renderCondition).join("")}
      </div>
    </div>

    <div class="tab-panel" data-panel="medicine">
      <div class="panel-block">
        ${renderList(assessment.medicineGuidance || [])}
      </div>
    </div>

    <div class="tab-panel" data-panel="diet">
      <div class="panel-block">
        ${renderList(assessment.dietGuidance || [])}
      </div>
    </div>

    <div class="tab-panel" data-panel="care">
      <div class="panel-block">
        <p><strong>Self-care and monitoring</strong></p>
        ${renderList(assessment.selfCare || [])}
      </div>
      <div class="panel-block">
        <p><strong>Questions for a clinician</strong></p>
        ${renderList(assessment.questionsForClinician || [])}
      </div>
      <p class="meta-line">${escapeHtml(assessment.disclaimer || "")}</p>
      <p class="meta-line">${escapeHtml(modelLabel(assessment.meta))} · ${escapeHtml(formatTime(assessment.meta?.generatedAt))}</p>
    </div>
  `;

  bindTabs();
}

function renderCondition(condition) {
  return `
    <article class="condition-card">
      <span class="fit-tag">${escapeHtml(condition.fit || "review")}</span>
      <h4>${escapeHtml(condition.name || "Clinical pattern")}</h4>
      <p>${escapeHtml(condition.why || "")}</p>
      <p><strong>Watch for:</strong> ${escapeHtml(condition.watchFor || "Worsening symptoms or new red flags.")}</p>
    </article>
  `;
}

function renderList(items) {
  if (!items.length) {
    return `<p class="meta-line">No specific items generated.</p>`;
  }
  return `<ul class="guidance-list">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
}

function bindTabs() {
  const tabButtons = resultsContent.querySelectorAll(".tab-button");
  const panels = resultsContent.querySelectorAll(".tab-panel");

  tabButtons.forEach((button) => {
    button.addEventListener("click", () => {
      const selected = button.dataset.tab;
      tabButtons.forEach((item) => item.classList.toggle("active", item === button));
      panels.forEach((panel) => panel.classList.toggle("active", panel.dataset.panel === selected));
    });
  });
}

function renderError(error) {
  urgencyChip.className = "urgency-chip urgent";
  urgencyChip.textContent = "Needs review";
  resultsContent.className = "results-content";
  resultsContent.innerHTML = `
    <div class="red-box">
      <p><strong>Assessment could not run.</strong> ${escapeHtml(error.message)}</p>
    </div>
    <div class="panel-block">
      <p>If symptoms feel severe, worsening, or unsafe, contact a licensed clinician or emergency services rather than waiting for the app.</p>
    </div>
  `;
}

function urgencyLabel(urgency) {
  const labels = {
    emergency: "Emergency",
    urgent: "Prompt care",
    routine: "Routine review",
    self_care: "Self-care + monitor"
  };
  return labels[urgency] || "Review";
}

function modelLabel(meta = {}) {
  if (!meta.source) {
    return "Local safety engine";
  }
  if (meta.source === "openai") {
    return `LLM: ${meta.modelStatus}`;
  }
  return `Local: ${meta.modelStatus}`;
}

function formatTime(value) {
  if (!value) {
    return "";
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short"
    }).format(new Date(value));
  } catch {
    return value;
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
