const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 1_000_000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml; charset=utf-8",
  ".ico": "image/x-icon"
};

const SYSTEM_PROMPT = [
  "You are CareLens, a cautious medical information assistant for triage support.",
  "You are not a doctor and must not provide a definitive diagnosis.",
  "Never prescribe medications, doses, or treatment plans. You may discuss general over-the-counter medicine categories and safety cautions.",
  "Always advise emergency care for emergency red flags and clinician/pharmacist review for medication decisions.",
  "Consider age, pregnancy, allergies, chronic conditions, current medicines, severity, duration, and vitals.",
  "Use plain language and keep every recommendation practical, conservative, and safety-oriented.",
  "Return only structured JSON that matches the requested schema."
].join("\n");

const assessmentSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "urgency",
    "summary",
    "redFlags",
    "possibleConditions",
    "medicineGuidance",
    "dietGuidance",
    "selfCare",
    "questionsForClinician",
    "disclaimer"
  ],
  properties: {
    urgency: { type: "string", enum: ["emergency", "urgent", "routine", "self_care"] },
    summary: { type: "string" },
    redFlags: { type: "array", items: { type: "string" } },
    possibleConditions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "fit", "why", "watchFor"],
        properties: {
          name: { type: "string" },
          fit: { type: "string", enum: ["higher", "moderate", "lower"] },
          why: { type: "string" },
          watchFor: { type: "string" }
        }
      }
    },
    medicineGuidance: { type: "array", items: { type: "string" } },
    dietGuidance: { type: "array", items: { type: "string" } },
    selfCare: { type: "array", items: { type: "string" } },
    questionsForClinician: { type: "array", items: { type: "string" } },
    disclaimer: { type: "string" }
  }
};

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url === "/api/assess") {
      await handleAssessment(req, res);
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      serveStatic(req, res);
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  } catch (error) {
    sendJson(res, 500, { error: "Unexpected server error", detail: error.message });
  }
});

server.listen(PORT, () => {
  console.log(`CareLens Health LLM running at http://localhost:${PORT}`);
});

async function handleAssessment(req, res) {
  const payload = await readJsonBody(req);
  const patient = normalizeInput(payload);
  const localAssessment = buildLocalAssessment(patient);

  if (!process.env.OPENAI_API_KEY) {
    sendJson(res, 200, withMeta(localAssessment, "local_safety_engine", "No OPENAI_API_KEY set"));
    return;
  }

  if (typeof fetch !== "function") {
    sendJson(res, 200, withMeta(localAssessment, "local_safety_engine", "Node fetch is unavailable; use Node 18+ for live LLM calls"));
    return;
  }

  try {
    const llmAssessment = await runLlmAssessment(patient, localAssessment);
    const merged = mergeSafetyAssessment(localAssessment, llmAssessment);
    sendJson(res, 200, withMeta(merged, "openai", process.env.OPENAI_MODEL || "gpt-4.1-mini"));
  } catch (error) {
    const fallback = {
      ...localAssessment,
      summary: `${localAssessment.summary} The live LLM call was unavailable, so this result used the local safety engine.`
    };
    sendJson(res, 200, withMeta(fallback, "local_safety_engine", error.message));
  }
}

async function runLlmAssessment(patient, localAssessment) {
  const model = process.env.OPENAI_MODEL || "gpt-4.1-mini";
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      input: [
        {
          role: "system",
          content: [{ type: "input_text", text: SYSTEM_PROMPT }]
        },
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: JSON.stringify({
                patient,
                localSafetySignals: {
                  urgency: localAssessment.urgency,
                  redFlags: localAssessment.redFlags,
                  possibleConditions: localAssessment.possibleConditions
                },
                outputRules: [
                  "Use the local red flags as a minimum safety floor.",
                  "Do not recommend prescription-only medicines unless saying they require a clinician.",
                  "Do not give dosages.",
                  "Mention diet and food choices relevant to symptoms and risk factors."
                ]
              })
            }
          ]
        }
      ],
      text: {
        format: {
          type: "json_schema",
          name: "medical_assessment",
          schema: assessmentSchema,
          strict: true
        }
      }
    })
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = data.error?.message || `OpenAI request failed with status ${response.status}`;
    throw new Error(message);
  }

  const outputText = extractOutputText(data);
  if (!outputText) {
    throw new Error("OpenAI response did not include structured output text");
  }

  return JSON.parse(outputText);
}

function extractOutputText(data) {
  if (typeof data.output_text === "string") {
    return data.output_text;
  }

  const chunks = [];
  for (const item of data.output || []) {
    for (const content of item.content || []) {
      if (content.type === "output_text" && typeof content.text === "string") {
        chunks.push(content.text);
      }
    }
  }
  return chunks.join("");
}

function mergeSafetyAssessment(localAssessment, llmAssessment) {
  const urgency = highestUrgency(localAssessment.urgency, llmAssessment.urgency);
  const redFlags = uniqueStrings([...localAssessment.redFlags, ...(llmAssessment.redFlags || [])]);

  return {
    ...llmAssessment,
    urgency,
    redFlags,
    disclaimer:
      llmAssessment.disclaimer ||
      "This is educational support, not a diagnosis. Contact a licensed clinician for medical decisions."
  };
}

function buildLocalAssessment(patient) {
  const haystack = makeHaystack(patient);
  const redFlags = detectRedFlags(patient, haystack);
  const vitals = parseVitals(patient);
  const possibleConditions = inferConditions(patient, haystack, vitals);
  const urgency = chooseUrgency(redFlags, patient, vitals, possibleConditions);
  const medicineGuidance = buildMedicineGuidance(patient, haystack, possibleConditions);
  const dietGuidance = buildDietGuidance(patient, haystack, vitals, possibleConditions);
  const selfCare = buildSelfCare(urgency, haystack);

  return {
    urgency,
    summary: buildSummary(patient, urgency, redFlags, possibleConditions),
    redFlags,
    possibleConditions,
    medicineGuidance,
    dietGuidance,
    selfCare,
    questionsForClinician: buildClinicianQuestions(patient, possibleConditions),
    disclaimer:
      "This tool provides educational triage support only. It is not a diagnosis, prescription, or substitute for care from a licensed clinician."
  };
}

function normalizeInput(payload = {}) {
  return {
    age: toNumberOrNull(payload.age),
    sex: safeString(payload.sex),
    pregnancy: safeString(payload.pregnancy),
    symptoms: safeString(payload.symptoms),
    duration: safeString(payload.duration),
    severity: clamp(toNumberOrNull(payload.severity) ?? 5, 1, 10),
    temperature: safeString(payload.temperature),
    heartRate: safeString(payload.heartRate),
    bloodPressure: safeString(payload.bloodPressure),
    glucose: safeString(payload.glucose),
    oxygen: safeString(payload.oxygen),
    chronicConditions: safeString(payload.chronicConditions),
    currentMedicines: safeString(payload.currentMedicines),
    allergies: safeString(payload.allergies),
    dietPreference: safeString(payload.dietPreference),
    goals: safeString(payload.goals)
  };
}

function detectRedFlags(patient, haystack) {
  const flags = [];
  const tests = [
    {
      match: /(chest pain|chest pressure|crushing chest|pain radiating to arm|pain radiating to jaw)/,
      label: "Chest pain or pressure can be an emergency, especially with sweating, nausea, breathlessness, or arm/jaw pain."
    },
    {
      match: /(shortness of breath|difficulty breathing|cannot breathe|can't breathe|blue lips|severe wheezing)/,
      label: "Trouble breathing or blue lips needs urgent emergency assessment."
    },
    {
      match: /(face droop|slurred speech|one-sided weakness|weakness on one side|stroke symptoms|sudden confusion)/,
      label: "Stroke-like symptoms need emergency care immediately."
    },
    {
      match: /(fainting|passed out|unconscious|new confusion|hard to wake)/,
      label: "Fainting, unconsciousness, or new confusion can signal a serious condition."
    },
    {
      match: /(seizure|convulsion)/,
      label: "A seizure or convulsion needs urgent medical evaluation."
    },
    {
      match: /(suicidal|suicide|self harm|self-harm|want to die)/,
      label: "Self-harm or suicidal thoughts require immediate crisis support."
    },
    {
      match: /(anaphylaxis|tongue swelling|throat swelling|swollen lips|severe allergic)/,
      label: "Possible severe allergic reaction needs emergency treatment."
    },
    {
      match: /(stiff neck)/,
      requires: /(fever|rash|headache)/,
      label: "Fever or rash with stiff neck can be a serious infection warning sign."
    },
    {
      match: /(vomiting blood|blood in vomit|black stool|blood in stool|severe dehydration|no urination)/,
      label: "Blood in vomit/stool or severe dehydration needs urgent care."
    }
  ];

  for (const test of tests) {
    if (test.match.test(haystack) && (!test.requires || test.requires.test(haystack))) {
      flags.push(test.label);
    }
  }

  if (/pregnan/.test(`${patient.pregnancy} ${haystack}`) && /(bleeding|severe abdominal pain|fainting|severe headache|vision changes)/.test(haystack)) {
    flags.push("Pregnancy with bleeding, severe abdominal pain, fainting, severe headache, or vision changes needs urgent medical care.");
  }

  const vitals = parseVitals(patient);
  if (vitals.temperatureC !== null && vitals.temperatureC >= 40) {
    flags.push("A fever around 40 C / 104 F or higher needs urgent medical advice.");
  }
  if (vitals.systolic !== null && vitals.diastolic !== null && (vitals.systolic >= 180 || vitals.diastolic >= 120)) {
    flags.push("Blood pressure at or above 180/120 is a hypertensive crisis range.");
  }
  if (vitals.heartRate !== null && (vitals.heartRate >= 130 || vitals.heartRate <= 40)) {
    flags.push("A very high or very low heart rate can need urgent assessment.");
  }
  if (vitals.oxygen !== null && vitals.oxygen <= 92) {
    flags.push("Oxygen saturation at or below 92% needs urgent medical assessment.");
  }
  if (patient.severity >= 9) {
    flags.push("Severe symptoms rated 9 or 10 out of 10 deserve urgent medical assessment.");
  }

  return uniqueStrings(flags);
}

function inferConditions(patient, haystack, vitals) {
  const candidates = [];
  const add = (name, score, why, watchFor) => {
    candidates.push({
      name,
      score,
      fit: score >= 72 ? "higher" : score >= 46 ? "moderate" : "lower",
      why,
      watchFor
    });
  };

  const fever = hasAny(haystack, ["fever", "high temperature", "chills"]) || (vitals.temperatureC !== null && vitals.temperatureC >= 38);
  const cough = hasAny(haystack, ["cough", "sore throat", "runny nose", "congestion", "sneezing"]);
  const aches = hasAny(haystack, ["body ache", "body pain", "fatigue", "tired", "weakness"]);
  const gi = hasAny(haystack, ["diarrhea", "vomiting", "nausea", "stomach pain", "abdominal pain", "cramps"]);
  const urinary = hasAny(haystack, ["burning urination", "painful urination", "frequent urination", "urine urgency", "blood in urine"]);
  const headache = hasAny(haystack, ["headache", "migraine", "light sensitivity"]);
  const rash = hasAny(haystack, ["rash", "hives", "itching", "skin redness", "swelling"]);
  const chest = hasAny(haystack, ["chest pain", "palpitation", "shortness of breath"]);
  const thirstUrination = hasAny(haystack, ["excessive thirst", "very thirsty"]) && hasAny(haystack, ["frequent urination", "peeing a lot"]);
  const anxiety = hasAny(haystack, ["anxiety", "panic", "stress", "insomnia", "racing thoughts"]);

  if (fever && cough) {
    add(
      "Respiratory infection such as cold, influenza, COVID-like illness, or bronchitis",
      aches ? 82 : 70,
      "Fever or chills with cough, sore throat, congestion, or body aches often fits a respiratory infection pattern.",
      "Breathing trouble, chest pain, oxygen drop, persistent high fever, dehydration, or symptoms worsening after initial improvement."
    );
  }

  if (gi) {
    add(
      "Gastroenteritis, food-borne illness, gastritis, or digestive irritation",
      fever ? 76 : 62,
      "Nausea, vomiting, diarrhea, cramps, or stomach pain cluster around digestive causes.",
      "Blood in stool/vomit, severe dehydration, severe localized abdominal pain, black stool, or symptoms lasting more than a few days."
    );
  }

  if (urinary) {
    add(
      "Urinary tract infection or urinary irritation",
      74,
      "Burning, urgency, frequent urination, or blood in urine can fit urinary infection or irritation.",
      "Fever, flank/back pain, pregnancy, vomiting, or kidney disease because these can need prompt clinician care."
    );
  }

  if (headache) {
    add(
      "Migraine, tension headache, dehydration, sinus symptoms, or blood-pressure related headache",
      fever ? 48 : 64,
      "Headache patterns can come from migraine, muscle tension, dehydration, sinus congestion, poor sleep, or elevated blood pressure.",
      "Sudden worst headache, weakness, confusion, stiff neck with fever, vision changes, head injury, or persistent severe pain."
    );
  }

  if (thirstUrination || (vitals.glucose !== null && vitals.glucose >= 200)) {
    add(
      "High blood sugar or diabetes risk",
      vitals.glucose !== null && vitals.glucose >= 200 ? 84 : 68,
      "Excessive thirst, frequent urination, fatigue, blurry vision, weight change, or high glucose readings can suggest high blood sugar.",
      "Vomiting, deep rapid breathing, confusion, severe weakness, or very high glucose readings need urgent care."
    );
  }

  if (vitals.systolic !== null && vitals.diastolic !== null && (vitals.systolic >= 140 || vitals.diastolic >= 90)) {
    add(
      "Elevated blood pressure or hypertension risk",
      vitals.systolic >= 160 || vitals.diastolic >= 100 ? 78 : 60,
      "The entered blood pressure is above common healthy ranges and should be rechecked correctly.",
      "Chest pain, breathlessness, severe headache, weakness, vision changes, or readings near 180/120."
    );
  }

  if (rash) {
    add(
      "Allergy, skin irritation, viral rash, or skin infection",
      58,
      "Rash, hives, itching, redness, or swelling can come from allergies, irritants, infections, or medicine reactions.",
      "Lip/tongue/throat swelling, breathing trouble, rapidly spreading redness, fever, severe pain, or a new medicine exposure."
    );
  }

  if (chest) {
    add(
      "Heart, lung, reflux, muscle strain, anxiety, or other chest symptom causes",
      50,
      "Chest symptoms have a wide range of causes and need caution because some are serious.",
      "Emergency symptoms include chest pressure, breathlessness, fainting, sweating, or pain spreading to arm, jaw, back, or neck."
    );
  }

  if (anxiety) {
    add(
      "Stress, anxiety, panic symptoms, sleep disruption, or mood-related strain",
      52,
      "Stress, panic feelings, insomnia, racing thoughts, and palpitations can overlap with anxiety patterns.",
      "Self-harm thoughts, chest pain, fainting, substance withdrawal, or symptoms that feel physically unusual."
    );
  }

  if (hasAny(haystack, ["fatigue", "tired", "weakness"]) && !fever) {
    add(
      "Fatigue from sleep, anemia, thyroid, nutrition, infection, stress, or metabolic causes",
      46,
      "Fatigue is common and nonspecific, so the pattern needs context from sleep, diet, mood, bleeding, medicines, and lab tests.",
      "Unexplained weight loss, shortness of breath, fainting, black stools, persistent fever, or worsening weakness."
    );
  }

  if (candidates.length === 0) {
    add(
      "General symptom pattern needing more clinical context",
      42,
      "The symptoms entered do not strongly match a single common pattern in the local safety engine.",
      "Worsening symptoms, new severe pain, persistent fever, dehydration, breathing issues, or any concern that feels unsafe."
    );
  }

  return candidates
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ score, ...condition }) => condition);
}

function chooseUrgency(redFlags, patient, vitals, possibleConditions) {
  if (redFlags.length > 0) {
    return redFlags.some((flag) => /emergency|stroke|breathing|chest|self-harm|suicidal|anaphylaxis|unconscious|180\/120/i.test(flag))
      ? "emergency"
      : "urgent";
  }

  if (patient.severity >= 7) {
    return "urgent";
  }

  if (vitals.temperatureC !== null && vitals.temperatureC >= 39) {
    return "urgent";
  }

  if (possibleConditions.some((condition) => condition.name.includes("Urinary") || condition.name.includes("High blood sugar"))) {
    return "routine";
  }

  return "self_care";
}

function buildSummary(patient, urgency, redFlags, possibleConditions) {
  const top = possibleConditions[0]?.name || "general symptoms";
  if (urgency === "emergency") {
    return `Your entries include possible emergency red flags. Seek emergency care now or call your local emergency number, especially if symptoms are current or worsening. The leading non-diagnostic pattern is: ${top}.`;
  }
  if (urgency === "urgent") {
    return `Your entries suggest symptoms that should be reviewed promptly by a clinician. The leading non-diagnostic pattern is: ${top}.`;
  }
  if (urgency === "routine") {
    return `Your entries do not show an emergency pattern in this tool, but a routine clinician review is sensible. The leading non-diagnostic pattern is: ${top}.`;
  }
  return `Your entries look most consistent with self-care plus monitoring, based on this tool. The leading non-diagnostic pattern is: ${top}.`;
}

function buildMedicineGuidance(patient, haystack, possibleConditions) {
  const guidance = [
    "Do not start, stop, or combine prescription medicines based only on this app; review decisions with a licensed clinician.",
    "For pain or fever, over-the-counter acetaminophen/paracetamol may be an option for some people, but avoid duplicate products and ask a clinician/pharmacist if you have liver disease, heavy alcohol use, or complex medicines.",
    "Anti-inflammatory medicines such as ibuprofen or naproxen are not right for everyone; get advice first if you are pregnant, have kidney disease, stomach ulcers, heart failure, uncontrolled blood pressure, take blood thinners, or have NSAID allergy.",
    "Antibiotics, steroids, inhalers, diabetes medicines, blood-pressure medicines, and antivirals require clinician direction."
  ];

  if (hasAny(haystack, ["cough", "congestion", "sore throat", "runny nose"])) {
    guidance.push("For cough or congestion, avoid stacking multi-symptom cold products because ingredients can overlap; a pharmacist can help choose a safer single-purpose option.");
  }
  if (hasAny(haystack, ["diarrhea", "vomiting", "nausea"])) {
    guidance.push("For vomiting or diarrhea, oral rehydration solution is often safer and more important than symptom-suppressing medicine; seek care for blood, dehydration, fever, severe pain, pregnancy, or older/frail patients.");
  }
  if (possibleConditions.some((condition) => condition.name.includes("Urinary"))) {
    guidance.push("Possible urinary infection usually needs testing and may need prescription treatment; do not rely on pain relievers alone if fever, flank pain, pregnancy, or symptoms persist.");
  }
  if (patient.allergies) {
    guidance.push(`Medicine allergy note: you entered "${patient.allergies}". Check every active ingredient with a pharmacist or clinician before taking anything new.`);
  }
  if (patient.currentMedicines) {
    guidance.push("Because you listed current medicines, ask a pharmacist to screen for interactions before adding over-the-counter medicines or supplements.");
  }

  return guidance;
}

function buildDietGuidance(patient, haystack, vitals, possibleConditions) {
  const diet = [
    "Build meals around vegetables or fruit, protein, high-fiber carbohydrates, and unsaturated fats unless a clinician has given you a specific restriction.",
    "Prioritize water and low-sugar fluids; dehydration can worsen headache, fatigue, constipation, dizziness, and infections."
  ];

  if (hasAny(haystack, ["fever", "cough", "sore throat", "congestion"])) {
    diet.push("For respiratory symptoms, warm fluids, soups, soft protein foods, and vitamin-rich fruits can support hydration and intake; avoid alcohol while sick.");
  }
  if (hasAny(haystack, ["diarrhea", "vomiting", "nausea", "stomach pain"])) {
    diet.push("For stomach symptoms, use small bland meals such as rice, bananas, toast, applesauce, crackers, broth, or soup; avoid greasy food, alcohol, and heavy dairy until improving.");
  }
  if (possibleConditions.some((condition) => condition.name.includes("High blood sugar")) || (vitals.glucose !== null && vitals.glucose >= 140)) {
    diet.push("For high blood-sugar risk, choose high-fiber carbohydrates, pair carbs with protein, avoid sugary drinks, and discuss glucose targets with a clinician.");
  }
  if (possibleConditions.some((condition) => condition.name.includes("blood pressure")) || (vitals.systolic !== null && vitals.systolic >= 130)) {
    diet.push("For blood-pressure risk, a DASH-style pattern can help: lower sodium, more fruits and vegetables, beans, nuts, low-fat dairy if tolerated, and fewer processed foods.");
  }
  if (/kidney/.test(patient.chronicConditions.toLowerCase())) {
    diet.push("Because kidney disease was mentioned, ask a clinician or dietitian before increasing potassium, protein, or electrolyte drinks.");
  }
  if (patient.dietPreference) {
    diet.push(`Diet preference noted: ${patient.dietPreference}. Keep the same pattern while emphasizing protein, fiber, hydration, and micronutrient variety.`);
  }
  if (patient.goals) {
    diet.push(`Health goal noted: ${patient.goals}. Use the goal to guide portion sizes and meal timing, but do not restrict food aggressively while acutely ill.`);
  }

  return diet;
}

function buildSelfCare(urgency, haystack) {
  if (urgency === "emergency") {
    return [
      "Do not wait for the app result if symptoms are severe or worsening.",
      "Call local emergency services or go to an emergency department now.",
      "If possible, have another person stay with you and bring a medicine/allergy list."
    ];
  }

  const care = [
    "Track symptom start time, temperature, medicines taken, fluid intake, and any new or worsening signs.",
    "Rest, hydrate, and avoid alcohol or recreational substances while symptoms are active.",
    "Arrange clinical care if symptoms worsen, persist, or do not match your usual pattern."
  ];

  if (hasAny(haystack, ["fever", "cough", "sore throat", "congestion"])) {
    care.push("Consider masking and reducing close contact while you have fever or respiratory symptoms.");
  }
  if (hasAny(haystack, ["vomiting", "diarrhea"])) {
    care.push("Use small frequent sips of oral rehydration fluid and seek care if you cannot keep fluids down.");
  }

  return care;
}

function buildClinicianQuestions(patient, possibleConditions) {
  const questions = [
    "What diagnosis or diagnoses should be ruled out first based on my symptoms and vitals?",
    "Do I need testing such as blood work, urine testing, swabs, imaging, or an ECG?",
    "Which medicines or supplements should I avoid given my allergies, conditions, and current medicines?",
    "What changes would mean I should seek urgent or emergency care?"
  ];

  if (possibleConditions.some((condition) => condition.name.includes("High blood sugar"))) {
    questions.push("Should I check fasting glucose, A1C, ketones, or home glucose readings?");
  }
  if (possibleConditions.some((condition) => condition.name.includes("blood pressure"))) {
    questions.push("How should I measure blood pressure at home, and when should I seek urgent care for a reading?");
  }
  if (/pregnan/i.test(patient.pregnancy)) {
    questions.push("Are these symptoms concerning in pregnancy, and do I need obstetric assessment?");
  }

  return questions;
}

function parseVitals(patient) {
  const temperatureRaw = toNumberOrNull(patient.temperature);
  let temperatureC = null;
  if (temperatureRaw !== null) {
    temperatureC = temperatureRaw > 45 ? (temperatureRaw - 32) * (5 / 9) : temperatureRaw;
  }

  const bp = parseBloodPressure(patient.bloodPressure);

  return {
    temperatureC,
    heartRate: toNumberOrNull(patient.heartRate),
    systolic: bp.systolic,
    diastolic: bp.diastolic,
    glucose: toNumberOrNull(patient.glucose),
    oxygen: toNumberOrNull(patient.oxygen)
  };
}

function parseBloodPressure(value) {
  const match = String(value || "").match(/(\d{2,3})\s*\/\s*(\d{2,3})/);
  if (!match) {
    return { systolic: null, diastolic: null };
  }
  return { systolic: Number(match[1]), diastolic: Number(match[2]) };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("Invalid JSON request body"));
      }
    });
    req.on("error", reject);
  });
}

function serveStatic(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = decodeURIComponent(requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname);
  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendText(res, 403, "Forbidden");
    return;
  }

  fs.readFile(filePath, (error, content) => {
    if (error) {
      sendText(res, 404, "Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=3600"
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(content);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function sendText(res, status, text) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}

function withMeta(assessment, source, modelStatus) {
  return {
    ...assessment,
    meta: {
      source,
      modelStatus,
      generatedAt: new Date().toISOString()
    }
  };
}

function makeHaystack(patient) {
  return Object.values(patient).join(" ").toLowerCase();
}

function hasAny(text, terms) {
  return terms.some((term) => text.includes(term));
}

function safeString(value) {
  return String(value || "").trim().slice(0, 3000);
}

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const number = Number(String(value).replace(/[^\d.-]/g, ""));
  return Number.isFinite(number) ? number : null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function uniqueStrings(values) {
  return [...new Set(values.filter(Boolean).map((value) => String(value).trim()))];
}

function highestUrgency(a, b) {
  const order = ["self_care", "routine", "urgent", "emergency"];
  return order[Math.max(order.indexOf(a), order.indexOf(b))] || "routine";
}
