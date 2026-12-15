# 🤖 Artificial Intelligence Transparency & EU AI Act Compliance

**Regulation (EU) 2024/1689 (European Union Artificial Intelligence Act)**  
**Project:** APEX TELEMETRY

This document provides official transparency disclosures regarding the role and usage of Artificial Intelligence (AI) and algorithmic systems in connection with **APEX TELEMETRY**, in compliance with European Union AI transparency standards and Regulation (EU) 2024/1689 (the "EU AI Act").

---

## 1. AI Transparency in Software Development (Article 50 Transparency)

In accordance with ethical software engineering principles and EU transparency guidelines:

* **AI-Assisted Development**: Portions of the codebase, documentation, structural formatting, refactoring, test suites, and styling/UI optimization of the APEX TELEMETRY application were developed with the assistance of Generative Artificial Intelligence (AI) tools and Large Language Models (LLMs).
* **Human Oversight & Verification**: All AI-assisted source code, algorithmic formulations, native wrappers (such as Windows Portable Devices C# and Linux/macOS MTP C helpers), data parsers, and UI components have undergone human architectural review, testing, and engineering validation. No unverified, fully autonomous code is shipped to production.

---

## 2. In-App Data Processing & Algorithmic Classification

APEX TELEMETRY is a desktop analysis and synchronization suite for electric bicycle telemetry data. Analysis runs locally; the optional map background uses online tiles. For legal, regulatory, and technical clarity:

* **Deterministic Core Analytics**: The dashboard charts, speed/power metrics, thermal peaks, battery discharge accounting, and assist-level calculations rely strictly on **deterministic algorithms and mathematical aggregation** (evaluating CSV telemetry columns such as speed, motor power, rider power, battery voltage/percentage, cadence RPM, and motor/controller temperatures).
* **Optional On-Demand AI Riding Evaluation**: When the user explicitly clicks **Evaluate my riding with AI** and runs an evaluation, the app sends a localized prompt and compact telemetry CSV payload either to a local AI runtime on `localhost` / `127.0.0.1` (Ollama or a local OpenAI-compatible server such as Foundry Local / LM Studio) or to a user-selected third-party free-tier API (Google Gemini, Groq, or OpenRouter `:free`) using the user's own API key. No background AI calls, profiling, biometric categorization, or autonomous vehicle control occur.
* **EU AI Act Article 50 Content Transparency**: In the evaluation dialog, AI responses are explicitly labeled as AI-generated analysis derived from CSV telemetry, advising riders to verify safety and mechanical recommendations before riding. Output quality, numerical accuracy, and language adherence vary depending on the selected cloud or local model and, for local runtimes, the host hardware capabilities.
* **Deterministic USB Synchronization**: The direct USB synchronization mechanism interacts with mobile devices via the Windows Portable Devices (WPD) API on Windows, GIO/GVFS + `libmtp` on Linux and a bundled `libmtp` on macOS using strictly deterministic file enumeration and byte-copy streaming logic without automated AI decision systems.
* **GPS Gap Estimates**: Short missing-coordinate gaps may be interpolated using explicit duration, distance and sample-count thresholds. These estimates are labeled in the map, do not alter the source CSV and do not infer the actual trail or use an AI routing model.

---

## 3. EU AI Act Risk Categorization & Compliance

Under the tiered risk framework established by Regulation (EU) 2024/1689:

| Framework Tier | Status / Assessment for APEX TELEMETRY |
| :--- | :--- |
| **Prohibited AI Practices (Article 5)** | **Compliant / Not Applicable**: APEX TELEMETRY does not employ manipulative techniques, social scoring, biometric exploitation, behavioral distortion, or subliminal manipulation. |
| **High-Risk AI Systems (Article 6 & Annex III)** | **Not Applicable**: APEX TELEMETRY is a desktop consumer utility for post-ride telemetry analysis and file transfer. It is not an AI safety component for critical infrastructure, medical devices, law enforcement, employment, or life-safety critical machinery under Annex III. |
| **Transparency Obligations for GPAI / AI Content (Article 50 & 52)** | **Fully Compliant**: Satisfied through this public transparency disclosure and corresponding project documentation. |
| **Minimal Risk Category** | **Applicable Classification**: The application falls under the **Minimal / Low Risk** category of software utilities, which are permitted to operate freely without restrictive CE-marking certification requirements under the EU AI Act. |

---

## 4. Contact & Inquiries

For regulatory questions or verification concerning this transparency statement, please reach out via the official project repository issue tracker.
