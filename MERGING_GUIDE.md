# 🔄 Website-to-Desktop Merging Guide & Protocol

> **Engineering Protocol for Propagating Website Changes to Putman Desktop**  
> *Workflow Philosophy:* **Website First, Desktop Follows.**  
> *Rule:* Changes are perfected and verified on the Website (`Putman` - Port 3000) first, then selectively ported to Desktop (`PutmanDesktop` - Port 3334).

---

## 1. Merging Governance & Mandatory Agent Protocol

When bringing changes from the Website to Desktop:
1. **Always Ask Approval First**: The agent MUST ask the user's explicit permission before touching any file in `PutmanDesktop`.
2. **Be Straightforward & Concise**: State exactly which files need merging and what will be affected without throwing long walls of text.
3. **Assess Impact**: Identify what desktop features get affected before touching code.
4. **Preserve Decoupled Ports**: Desktop MUST remain strictly on **Port 3334** (`DESKTOP_PORT`), isolated from the website.

---

## 2. Shared vs. Divergent Architecture Matrix

| Domain / Layer | Shared? | Status & Porting Rules |
| :--- | :---: | :--- |
| **UI Components & Layout** | ✅ Yes | Safe to copy (`src/components/`, `src/features/`, themes, dark mode styles, JSON viewer). |
| **LocalStorage & Object IDs** | ✅ Yes | Fully shared. MongoDB-style `workflowId` and `apiId` logic (`workflowLocalStorage.ts`) must remain identical. Strictly read-only `getLocalWorkflows` and defensive carried data preservation. |
| **Data Contracts & Types** | ✅ Yes | `WorkflowData`, `IWorkflowStepData`, and telemetry types are identical. |
| **API Execution Engine** | ❌ **NO** | **DIVERGENT.** Desktop uses **ONLY** the native Rust Tokio OS core (`window.putmanDesktop`). AutoCannon-grade raw TCP socket engine with 0-allocation buffers and streaming `httparse`. Never port browser `fetch` or Edge Runner logic to Desktop. |
| **Server & Electron Lifecycle** | ❌ **NO** | **DIVERGENT.** Desktop has Electron `main.js`, `preload.js`, and its isolated standalone server on Port 3334. |

---

## 3. Step-by-Step Merge Checklist

When porting an approved feature from Website to Desktop:

1. **Identify Shared Files**:
   - Check if the change is UI, styling, or LocalStorage logic.
   - Verify it does NOT touch API routing or execution dispatchers.
2. **Draft the Merge Plan**:
   - List the target files in `PutmanDesktop/`.
   - Explain what will be updated in 2–3 concise sentences.
3. **Request User Approval**:
   - Ask: *"Do you approve merging [Feature Name] into Desktop (`PutmanDesktop`)?"*
4. **Apply Changes**:
   - Update the files in `PutmanDesktop/`.
   - Build Next.js in `Putman`: `npm run build`
   - Run the automated standalone sync script:
     ```bash
     npm run sync:standalone
     ```
   - If Rust core was updated, recompile via:
     ```bash
     npm run build:rust
     ```
   - Clear Electron cache if needed: `rm -rf ~/.config/putman-desktop/Cache ~/.config/putman-desktop/'Code Cache'`
5. **Verify**:
   - Launch Desktop via `./run.sh` or `npm start` and verify Port 3334 loads cleanly with the Rust engine connected.
