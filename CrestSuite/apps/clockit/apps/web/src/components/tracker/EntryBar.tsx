import { useEffect, useRef, useState } from "react";
import { fmtDuration, parseDuration } from "./format";
import { promptDialog } from "../ui/notify";
import { CustomFieldInputs, CustomFieldDef } from "../customFields/CustomFieldInputs";

/** "HH:MM" -> total minutes */
function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

interface Props {
  projects: any[];
  tasks: any[];
  running: any | null;
  elapsed: number;
  desc: string;
  setDesc: (v: string) => void;
  projectId: string;
  setProjectId: (v: string) => void;
  taskId: string;
  setTaskId: (v: string) => void;
  onSelectTask?: (taskId: string) => void;
  tags: string[];
  setTags: (v: string[]) => void;
  billable: boolean;
  setBillable: (v: boolean) => void;
  onStart: () => void;
  onStop: () => void;
  onManualAdd: (start: string, end: string) => void;
  onCreateProject: (name: string) => void;
  /** Creating projects from the tracker is an admin-only action */
  canCreateProject?: boolean;
  /** Active custom fields for time entries, captured with the new entry */
  customFieldDefs?: CustomFieldDef[];
  customFieldValues?: Record<string, any>;
  setCustomFieldValues?: (values: Record<string, any>) => void;
  error: string | null;
  /** User's configured day start time, e.g. "09:00" */
  dayStart?: string;
  /** All existing entries (used to find the last end time on the selected date) */
  allEntries?: any[];
  /** Favourite project IDs */
  favorites?: Set<string>;
  onToggleFavorite?: (projectId: string) => void;
}

// REQ-TT-F01..F07: manual entry bar with description, project, tags, billable, timer + mode switch
export function EntryBar(props: Props) {
  const [mode, setMode] = useState<"timer" | "manual">("timer");
  const [showTags, setShowTags] = useState(false);
  const [tagInput, setTagInput] = useState("");
  const [showProjectPicker, setShowProjectPicker] = useState(false);
  const [expandedProject, setExpandedProject] = useState<string | null>(null);
  const [pickerSearch, setPickerSearch] = useState("");
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showProjectPicker) return;
    const close = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setShowProjectPicker(false);
        setExpandedProject(null);
        setPickerSearch("");
      }
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [showProjectPicker]);

  function handlePickProject(projectId: string, taskId: string | null) {
    props.setProjectId(projectId);
    props.setTaskId(taskId ?? "");
    if (taskId && props.onSelectTask) props.onSelectTask(taskId);
    setShowProjectPicker(false);
    setExpandedProject(null);
    setPickerSearch("");
  }

  function handleClearProject() {
    props.setProjectId("");
    props.setTaskId("");
    setShowProjectPicker(false);
    setExpandedProject(null);
    setPickerSearch("");
  }

  const [manualDate, setManualDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [manualStart, setManualStart] = useState("09:00");
  const [manualEnd, setManualEnd] = useState("10:00");
  const [totalHours, setTotalHours] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);

  const selectedProject = props.projects.find((p: any) => p.id === props.projectId);
  const selectedTask = props.tasks.find((t: any) => t.id === props.taskId);

  // Derive the next available start time for the selected date:
  // end of the last entry on that day, or the configured day-start time
  // when no entries exist yet.
  function getNextStart(date: string): string {
    const dayEntries = (props.allEntries ?? [])
      .filter((e) => e.end && e.start.slice(0, 10) === date)
      .sort((a, b) => new Date(b.end).getTime() - new Date(a.end).getTime());
    const candidate = dayEntries[0];
    if (candidate) {
      const last = new Date(candidate.end);
      return `${String(last.getHours()).padStart(2, "0")}:${String(last.getMinutes()).padStart(2, "0")}`;
    }
    return props.dayStart ?? "09:00";
  }

  // When switching to manual mode or changing the date, seed start/end from
  // the last entry on that day (or day-start) only when totalHours is empty.
  function seedTimes(date: string) {
    const next = getNextStart(date);
    setManualStart(next);
    // Default end = start + 1 h
    const [h, m] = next.split(":").map(Number);
    const endMin = h * 60 + m + 60;
    if (endMin <= 24 * 60) {
      setManualEnd(
        `${String(Math.floor(endMin / 60)).padStart(2, "0")}:${String(endMin % 60).padStart(2, "0")}`
      );
    }
  }

  // Re-seed times whenever entries change (e.g. after a deletion) so the
  // suggested start always continues from the last existing entry's end.
  const prevEntriesRef = useRef(props.allEntries);
  useEffect(() => {
    if (mode !== "manual") return;
    if (prevEntriesRef.current === props.allEntries) return;
    prevEntriesRef.current = props.allEntries;
    const next = getNextStart(manualDate);
    setManualStart(next);
    const [h, m] = next.split(":").map(Number);
    const endMin = h * 60 + m + 60;
    if (endMin <= 24 * 60) {
      setManualEnd(
        `${String(Math.floor(endMin / 60)).padStart(2, "0")}:${String(endMin % 60).padStart(2, "0")}`
      );
    }
  }, [props.allEntries]); // eslint-disable-line react-hooks/exhaustive-deps

  function handleSwitchToManual() {
    setMode("manual");
    seedTimes(manualDate);
  }

  function handleDateChange(date: string) {
    setManualDate(date);
    setTotalHours("");
    setManualError(null);
    seedTimes(date);
  }

  // When totalHours is filled, auto-calculate start and end from the next
  // available slot on the selected date.
  function handleTotalHoursChange(val: string) {
    setTotalHours(val);
    setManualError(null);
    if (!val.trim()) return;
    const secs = parseDuration(val);
    if (secs === null || secs <= 0) return;
    const nextStart = getNextStart(manualDate);
    const [sh, sm] = nextStart.split(":").map(Number);
    const startMin = sh * 60 + sm;
    const endMin = startMin + Math.round(secs / 60);
    if (endMin > 24 * 60) {
      setManualError("Total hours would exceed the 24-hour daily limit.");
      return;
    }
    setManualStart(nextStart);
    setManualEnd(
      `${String(Math.floor(endMin / 60)).padStart(2, "0")}:${String(endMin % 60).padStart(2, "0")}`
    );
  }

  function validate(): boolean {
    const startMin = toMinutes(manualStart);
    const endMin = toMinutes(manualEnd);
    if (endMin <= startMin) {
      setManualError("End time must be after start time.");
      return false;
    }
    // Only enforce the 24-hour limit against entries that do NOT overlap the
    // new entry's time range — overlapping entries will be rejected by the
    // server's overlap check, not counted toward the daily total here.
    // This allows filling a gap left by a deleted entry without a false
    // "exceeds 24 hours" error when the remaining entries already cover part
    // of the day.
    const newStartMs = new Date(`${manualDate}T${manualStart}`).getTime();
    const newEndMs = new Date(`${manualDate}T${manualEnd}`).getTime();
    const dayEntries = (props.allEntries ?? []).filter(
      (e) => e.end && e.start.slice(0, 10) === manualDate
    );
    const nonOverlappingSeconds = dayEntries
      .filter((e: any) => {
        const eStart = new Date(e.start).getTime();
        const eEnd = new Date(e.end).getTime();
        return eEnd <= newStartMs || eStart >= newEndMs;
      })
      .reduce((sum: number, e: any) => {
        return sum + Math.round((new Date(e.end).getTime() - new Date(e.start).getTime()) / 1000);
      }, 0);
    const newSeconds = (endMin - startMin) * 60;
    if (nonOverlappingSeconds + newSeconds > 24 * 3600) {
      setManualError("Adding this entry would exceed the 24-hour daily limit.");
      return false;
    }
    return true;
  }

  function handleManualAdd() {
    setManualError(null);
    if (!validate()) return;
    props.onManualAdd(
      new Date(`${manualDate}T${manualStart}`).toISOString(),
      new Date(`${manualDate}T${manualEnd}`).toISOString()
    );
    // After adding, advance the start/end to the new entry's end time
    setTotalHours("");
    const endMin = toMinutes(manualEnd);
    const nextH = Math.floor(endMin / 60);
    const nextM = endMin % 60;
    const nextStart = `${String(nextH).padStart(2, "0")}:${String(nextM).padStart(2, "0")}`;
    setManualStart(nextStart);
    const nextEnd = endMin + 60 <= 24 * 60
      ? `${String(nextH + 1).padStart(2, "0")}:${String(nextM).padStart(2, "0")}`
      : nextStart;
    setManualEnd(nextEnd);
  }

  function addTag() {
    const t = tagInput.trim();
    if (t && !props.tags.includes(t)) props.setTags([...props.tags, t]);
    setTagInput("");
  }

  async function handleNewProject() {
    const name = await promptDialog({
      title: "Create new project",
      label: "Project name",
      placeholder: "e.g. Website Redesign",
      confirmLabel: "Create",
    });
    if (name) props.onCreateProject(name);
  }

  return (
    <div className="bg-white border rounded-lg shadow-sm">
      {/* Row 1: description + project/task selectors */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-2 px-3 pt-3 pb-2 border-b border-slate-100">
        <textarea
          className="flex-1 min-w-0 border rounded px-2 py-1.5 text-sm resize-none focus:outline-none focus:border-indigo-400"
          placeholder="What are you working on?"
          value={props.desc}
          rows={1}
          onChange={(e) => props.setDesc(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
              e.preventDefault();
              if (!props.running && props.projectId) props.onStart();
            }
          }}
        />
        {/* Combined project + task picker */}
        <div className="flex items-center gap-1 shrink-0 sm:max-w-[50%]">
          <div className="relative" ref={pickerRef}>
            <button
              onClick={() => setShowProjectPicker((v) => !v)}
              className="flex items-center gap-1.5 border rounded px-2 py-1.5 text-sm max-w-[200px] hover:border-indigo-400 focus:outline-none"
              title={selectedProject ? `${selectedProject.name}${selectedTask ? ` • ${selectedTask.name}` : ""}` : "Select project"}
            >
              {selectedProject ? (
                <>
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: selectedProject.color ?? "#94a3b8" }}
                  />
                  <span className="truncate">
                    {selectedProject.name}{selectedTask ? ` • ${selectedTask.name}` : ""}
                  </span>
                  <span
                    onClick={(e) => { e.stopPropagation(); handleClearProject(); }}
                    className="ml-0.5 text-slate-400 hover:text-red-500 leading-none cursor-pointer"
                    title="Clear project"
                  >×</span>
                </>
              ) : (
                <span className="text-slate-400">No project</span>
              )}
              <svg className={`w-3 h-3 ml-auto shrink-0 text-slate-400 transition-transform ${showProjectPicker ? "rotate-180" : ""}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {showProjectPicker && (
              <div className="absolute right-0 top-full mt-1 z-30 bg-white border rounded-lg shadow-xl w-72 max-h-80 flex flex-col">
                <div className="p-2 border-b">
                  <input
                    autoFocus
                    type="text"
                    placeholder="Search projects…"
                    value={pickerSearch}
                    onChange={(e) => setPickerSearch(e.target.value)}
                    className="w-full border rounded px-2 py-1.5 text-sm focus:outline-none focus:border-indigo-400"
                  />
                </div>
                <div className="overflow-y-auto flex-1">
                  {/* No project option */}
                  <button
                    onClick={handleClearProject}
                    className={`w-full text-left px-3 py-2 text-sm hover:bg-slate-50 flex items-center gap-2 border-b ${
                      !props.projectId ? "text-indigo-600 font-medium" : "text-slate-600"
                    }`}
                  >
                    <span className="w-2 h-2 rounded-full shrink-0 bg-slate-300" />
                    No project
                  </button>
                  {(() => {
                    const search = pickerSearch.toLowerCase();
                    const filtered = props.projects.filter((p: any) =>
                      !search || p.name.toLowerCase().includes(search)
                    );
                    const favs = props.favorites ?? new Set<string>();
                    const sorted = [
                      ...filtered.filter((p: any) => favs.has(p.id)),
                      ...filtered.filter((p: any) => !favs.has(p.id)),
                    ];
                    return sorted.map((project: any) => (
                      <div key={project.id} className="border-b last:border-b-0">
                        <div className="flex items-center">
                          <button
                            onClick={(e) => { e.stopPropagation(); props.onToggleFavorite?.(project.id); }}
                            title={favs.has(project.id) ? "Remove from favourites" : "Add to favourites"}
                            className="pl-2 pr-1 py-2 text-base leading-none shrink-0"
                          >
                            <span className={favs.has(project.id) ? "text-amber-400" : "text-slate-300 hover:text-amber-300"}>★</span>
                          </button>
                          <button
                            onClick={() => {
                              const tasks: any[] = project.tasks ?? [];
                              if (tasks.length > 0) {
                                setExpandedProject((cur) => (cur === project.id ? null : project.id));
                              } else {
                                handlePickProject(project.id, null);
                              }
                            }}
                            className={`flex-1 text-left px-2 py-2 text-sm hover:bg-slate-50 flex items-center gap-2 min-w-0 ${
                              props.projectId === project.id && !props.taskId ? "text-indigo-600 font-medium" : ""
                            }`}
                          >
                            <span
                              className="w-2 h-2 rounded-full shrink-0"
                              style={{ backgroundColor: project.color ?? "#94a3b8" }}
                            />
                            <span className="truncate">{project.name}</span>
                            {(project.tasks?.length ?? 0) > 0 && (
                              <span className="ml-auto text-slate-400 shrink-0">
                                {expandedProject === project.id ? "▾" : "▸"}
                              </span>
                            )}
                          </button>
                        </div>
                        {expandedProject === project.id && (
                          <>
                            <button
                              onClick={() => handlePickProject(project.id, null)}
                              className={`w-full text-left pl-9 pr-3 py-1.5 text-xs border-t hover:bg-slate-50 ${
                                props.projectId === project.id && !props.taskId ? "text-indigo-600 font-medium" : "text-slate-600"
                              }`}
                            >
                              No task
                            </button>
                            {(project.tasks ?? []).map((task: any) => (
                              <button
                                key={task.id}
                                onClick={() => handlePickProject(project.id, task.id)}
                                className={`w-full text-left pl-9 pr-3 py-1.5 text-xs border-t hover:bg-slate-50 truncate ${
                                  props.projectId === project.id && props.taskId === task.id
                                    ? "text-indigo-600 font-medium"
                                    : "text-slate-600"
                                }`}
                              >
                                {task.name}
                              </button>
                            ))}
                          </>
                        )}
                      </div>
                    ));
                  })()}
                </div>
              </div>
            )}
          </div>
          {props.canCreateProject && (
            <button
              title="Create new project"
              onClick={handleNewProject}
              className="px-1.5 py-1 text-indigo-600 hover:bg-indigo-50 rounded text-base leading-none"
            >+</button>
          )}
        </div>
      </div>

      {/* Row 2: tags, billable, timer/manual controls, mode toggle */}
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        {/* Tags popover */}
        <div className="relative">
          <button
            title="Tags"
            onClick={() => setShowTags((v) => !v)}
            className={`px-1.5 py-1 rounded text-base leading-none ${props.tags.length ? "text-indigo-600" : "text-slate-400"} hover:bg-slate-100`}
          >#</button>
          {showTags && (
            <div className="absolute left-0 top-full mt-1 z-20 bg-white border rounded shadow-lg p-3 w-52">
              <div className="flex gap-1 mb-2">
                <input
                  className="flex-1 border rounded px-2 py-1 text-sm"
                  placeholder="Add tag"
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addTag()}
                />
                <button onClick={addTag} className="px-2 py-1 bg-indigo-600 text-white rounded text-sm">Add</button>
              </div>
              <div className="flex flex-wrap gap-1">
                {props.tags.length === 0 && <span className="text-xs text-slate-400">No tags</span>}
                {props.tags.map((t) => (
                  <span key={t} className="text-xs bg-slate-100 rounded px-2 py-0.5 flex items-center gap-1">
                    {t}
                    <button onClick={() => props.setTags(props.tags.filter((x) => x !== t))} className="text-slate-400 hover:text-red-600">x</button>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Billable */}
        <button
          title="Billable"
          onClick={() => props.setBillable(!props.billable)}
          className={`px-1.5 py-1 rounded text-base font-semibold leading-none ${props.billable ? "text-emerald-600" : "text-slate-400"} hover:bg-slate-100`}
        >$</button>

        {/* Spacer */}
        <div className="hidden sm:block flex-1" />

        {mode === "timer" ? (
          <div className="flex items-center gap-2 ml-auto">
            <span className="font-mono text-base w-20 text-center tabular-nums">
              {props.running ? fmtDuration(props.elapsed) : "00:00:00"}
            </span>
            <button
              onClick={props.running ? props.onStop : props.onStart}
              className={`px-4 py-1.5 rounded text-white text-sm font-semibold ${
                props.running ? "bg-red-600 hover:bg-red-700" : "bg-indigo-600 hover:bg-indigo-700"
              }`}
            >
              {props.running ? "STOP" : "START"}
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-1.5 flex-wrap w-full lg:w-auto lg:ml-auto">
            <input
              type="date"
              className="border rounded px-2 py-1.5 text-sm w-36"
              value={manualDate}
              onChange={(e) => handleDateChange(e.target.value)}
            />
            <div className="flex items-center gap-1">
              <label className="text-xs text-slate-500 whitespace-nowrap">Hrs</label>
              <input
                type="text"
                className="border rounded px-2 py-1.5 text-sm w-16 font-mono"
                placeholder="1:30"
                value={totalHours}
                onChange={(e) => handleTotalHoursChange(e.target.value)}
                title="Duration (1:30, 1.5, 90m) — auto-fills start & end"
              />
            </div>
            <input
              type="time"
              className="border rounded px-2 py-1.5 text-sm w-28"
              value={manualStart}
              onChange={(e) => { setManualStart(e.target.value); setManualError(null); }}
            />
            <span className="text-slate-400 text-xs">–</span>
            <input
              type="time"
              className="border rounded px-2 py-1.5 text-sm w-28"
              value={manualEnd}
              onChange={(e) => { setManualEnd(e.target.value); setManualError(null); }}
            />
            <button
              onClick={handleManualAdd}
              className="px-4 py-1.5 rounded text-white text-sm font-semibold bg-indigo-600 hover:bg-indigo-700"
            >ADD</button>
          </div>
        )}

        {/* Mode toggle */}
        <div className="flex flex-col gap-0.5 ml-1">
          <button
            title="Timer mode"
            onClick={() => setMode("timer")}
            className={`text-xs px-1 rounded leading-none ${mode === "timer" ? "text-indigo-600 font-bold" : "text-slate-400"}`}
          >&#9654;</button>
          <button
            title="Manual mode"
            onClick={() => handleSwitchToManual()}
            className={`text-xs px-1 rounded leading-none ${mode === "manual" ? "text-indigo-600 font-bold" : "text-slate-400"}`}
          >&#9776;</button>
        </div>
      </div>
      {/* Custom fields configured for time entries */}
      {!!props.customFieldDefs?.length && props.setCustomFieldValues && (
        <div className="px-4 pb-3 border-t pt-3">
          <CustomFieldInputs
            fields={props.customFieldDefs}
            values={props.customFieldValues ?? {}}
            onChange={props.setCustomFieldValues}
            compact
          />
        </div>
      )}
      {(props.error || manualError) && (
        <div className="px-4 pb-3 text-sm text-red-600">
          {manualError || props.error}
        </div>
      )}
    </div>
  );
}
