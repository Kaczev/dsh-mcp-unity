using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using UnityEditor;
using UnityEditor.Compilation;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace DshUnityMcp {
[InitializeOnLoad]
public static class ProjectBridge {
    [Serializable] class Request { public string id; public string action; public long expires; }
    [Serializable] class Reply { public string id; public bool success; public string message; public int pid; }

    [Serializable] class OperationRequest {
        public string id;
        public string action;
        public int pid;
        public string creationDate;
        public long expires;
        public bool returnWithLogs;
        public int logsLimit;
    }

    [Serializable] class Progress {
        public string id;
        public string action;
        public int pid;
        public string status;
        public string message;
    }

    [Serializable] class OperationReply : Progress {
        public bool success;
        public int errorCount;
        public int warningCount;
        public List<CompilerLog> logs = new List<CompilerLog>();
        public bool logsTruncated;
        public bool isPlaying;
        public bool isPaused;
    }

    [Serializable] class CompilerLog {
        public string type;
        public string message;
        public string file;
        public int line;
        public int column;
    }

    enum Phase {
        AwaitingCompilation, Compiling, AwaitingCompileReload, CompileReloading, CompileReloaded,
        SwitchingPlayMode, PlayModeEntered, PlayModeAlreadyAtTarget, ResumingPlayMode, Finished
    }

    [Serializable] class Operation {
        public OperationRequest request;
        public OperationReply reply;
        public Phase phase;
        public long deadline;
    }

    const string ActiveKey = "DshUnityMcp.ProjectBridge.ActiveOperation.v1";
    const string RequestSuffix = ".operation.json";
    const string ClaimSuffix = ".claimed.json";
    // Keep SessionState small even if a compilation generates a large number of diagnostics.
    const int MaxStoredLogs = 200;
    const int MaxLogFieldLength = 4096;
    const long CompletionTimeoutMs = 10 * 60 * 1000;
    const double ScanInterval = .25;
    static readonly string Root = Path.GetFullPath(Path.Combine(Application.dataPath, "../Library/DshUnityMcp"));
    static readonly int EditorPid;
    static readonly string EditorCreationDate;
    static readonly List<OperationReply> pendingRejections = new List<OperationReply>();
    static Operation active;
    static object compilationContext;
    static bool playModeTransition;
    static double next;
    static double stableSince;

    static ProjectBridge() {
        using (var process = Process.GetCurrentProcess()) {
            EditorPid = process.Id;
            EditorCreationDate = process.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture);
        }
        RestoreOperation();
        EditorApplication.update += Update;
        EditorApplication.playModeStateChanged += OnPlayModeStateChange;
        AssemblyReloadEvents.beforeAssemblyReload += BeforeAssemblyReload;
        CompilationPipeline.compilationStarted += OnCompilationStarted;
        CompilationPipeline.assemblyCompilationFinished += OnAssemblyCompilationFinished;
        CompilationPipeline.compilationFinished += OnCompilationFinished;
    }

    static void RestoreOperation() {
        string state = SessionState.GetString(ActiveKey, "");
        if (string.IsNullOrEmpty(state)) return;
        active = JsonUtility.FromJson<Operation>(state);
        if (active == null || !TargetsThisEditor(active.request) || active.reply == null) {
            active = null;
            SessionState.EraseString(ActiveKey);
            return;
        }
        switch (active.phase) {
            case Phase.CompileReloading:
                SetPhase(Phase.CompileReloaded);
                break;
            case Phase.SwitchingPlayMode:
            case Phase.PlayModeEntered:
            case Phase.PlayModeAlreadyAtTarget:
            case Phase.CompileReloaded:
            case Phase.Finished:
                break;
            default:
                Finish("unconfirmed", "An assembly reload interrupted tracking of the editor operation.");
                break;
        }
    }

    static void Update() {
        double now = EditorApplication.timeSinceStartup;
        bool editorBusy = EditorApplication.isCompiling || EditorApplication.isUpdating || IsChangingPlayMode();
        if (editorBusy) stableSince = 0;
        else if (stableSince == 0) stableSince = now;
        if (now < next) return;
        next = now + ScanInterval;

        if (active != null) AdvanceOperation(!editorBusy && now - stableSince >= ScanInterval);
        FlushRejections();
        if (!Directory.Exists(Root)) return;
        // Recovery after an assembly reload also finds any rejected claim whose reply could not be written.
        RecoverClaims();
        // A helper upgrade can itself trigger compilation. Leave requests withdrawable until the editor is idle.
        if (editorBusy) return;
        ScanOperations();
        if (active == null) ScanLegacyRequests();
    }

    static void ScanOperations() {
        foreach (var file in FindFiles("*" + RequestSuffix)) {
            OperationRequest request;
            try {
                request = JsonUtility.FromJson<OperationRequest>(File.ReadAllText(file));
            } catch (IOException) { continue; }
            catch (UnauthorizedAccessException) { continue; }
            catch (ArgumentException) { continue; }
            if (!TargetsThisEditor(request) || Path.GetFileName(file) != request.id + RequestSuffix) continue;
            if (request.action != "compile" && request.action != "play" && request.action != "stop") continue;
            if (request.expires <= UtcMilliseconds()) continue;

            // A caller can delete its inbox entry on cancellation. Only a successful rename takes ownership.
            try {
                File.Move(file, OperationFile(request.id, ClaimSuffix));
            } catch (IOException) { continue; }
            catch (UnauthorizedAccessException) { continue; }

            if (request.expires <= UtcMilliseconds()) {
                Reject(request, "The request expired before the editor could dispatch it.");
            } else if (active != null) {
                Reject(request, "The editor is already handling a compile or Play Mode operation.");
            } else if (request.action == "compile" && EditorApplication.isPlaying) {
                Reject(request, "Exit Play Mode before requesting script compilation and assembly reload.");
            } else {
                BeginOperation(request);
                // Dispatch may start a synchronous callback, compilation, or reload. Re-evaluate on the next scan.
                return;
            }
        }
    }

    static void BeginOperation(OperationRequest request) {
        bool compile = request.action == "compile";
        active = new Operation {
            request = request,
            reply = NewReply(request),
            phase = compile ? Phase.AwaitingCompilation : Phase.SwitchingPlayMode,
            deadline = UtcMilliseconds() + CompletionTimeoutMs
        };
        PersistOperation();
        WriteProgress(compile ? "compiling" : "switching", compile ? "Requesting a clean rebuild of editor scripts." : "Checking the requested Play Mode state.");
        if (request.expires <= UtcMilliseconds()) {
            Finish("failed", "The request expired before the editor could dispatch it.");
            return;
        }
        try {
            if (compile) {
                CompilationPipeline.RequestScriptCompilation(RequestScriptCompilationOptions.CleanBuildCache);
                return;
            }
            bool targetPlaying = request.action == "play";
            if (EditorApplication.isPlaying != targetPlaying) {
                EditorApplication.isPlaying = targetPlaying;
            } else if (targetPlaying && EditorApplication.isPaused) {
                SetPhase(Phase.ResumingPlayMode);
                EditorApplication.isPaused = false;
            } else {
                SetPhase(Phase.PlayModeAlreadyAtTarget);
            }
        } catch (Exception error) {
            Finish("failed", error.Message);
        }
    }

    static void OnCompilationStarted(object context) {
        if (active == null || active.phase != Phase.AwaitingCompilation) return;
        compilationContext = context;
        SetPhase(Phase.Compiling);
    }

    static void OnAssemblyCompilationFinished(string assembly, CompilerMessage[] messages) {
        if (active == null || active.phase != Phase.Compiling || messages == null) return;
        foreach (var message in messages) {
            var reply = active.reply;
            bool error = message.type == CompilerMessageType.Error;
            if (!error && message.type != CompilerMessageType.Warning) continue;
            if (error) reply.errorCount++;
            else reply.warningCount++;
            if (!active.request.returnWithLogs) continue;
            int limit = Math.Max(0, Math.Min(active.request.logsLimit, MaxStoredLogs));
            int insertionIndex = error ? reply.errorCount - 1 : reply.logs.Count;
            if (insertionIndex >= limit) {
                reply.logsTruncated = true;
                continue;
            }
            if (reply.logs.Count == limit) {
                reply.logs.RemoveAt(limit - 1);
                reply.logsTruncated = true;
            }
            reply.logs.Insert(insertionIndex, new CompilerLog {
                type = error ? "error" : "warning",
                message = BoundLogField(message.message),
                file = BoundLogField(message.file),
                line = message.line,
                column = message.column
            });
        }
    }

    static string BoundLogField(string value) {
        if (string.IsNullOrEmpty(value)) return "";
        if (value.Length <= MaxLogFieldLength) return value;
        active.reply.logsTruncated = true;
        int length = char.IsHighSurrogate(value[MaxLogFieldLength - 1]) ? MaxLogFieldLength - 1 : MaxLogFieldLength;
        return value.Substring(0, length);
    }

    static void OnCompilationFinished(object context) {
        if (active == null || active.phase != Phase.Compiling || !ReferenceEquals(compilationContext, context)) return;
        compilationContext = null;
        if (active.reply.errorCount > 0) {
            Finish("compile_errors", "Script compilation reported errors.");
        } else {
            SetPhase(Phase.AwaitingCompileReload);
            WriteProgress("reloading", "Script compilation finished. Waiting for an assembly reload and a stable editor update.");
        }
    }

    static void BeforeAssemblyReload() {
        stableSince = 0;
        if (active == null) return;
        if (active.phase == Phase.AwaitingCompileReload) {
            SetPhase(Phase.CompileReloading);
        } else if (active.phase == Phase.AwaitingCompilation || active.phase == Phase.Compiling || active.phase == Phase.ResumingPlayMode) {
            Finish("unconfirmed", "An assembly reload interrupted tracking of the editor operation.");
        }
    }

    static void OnPlayModeStateChange(PlayModeStateChange state) {
        stableSince = 0;
        playModeTransition = state == PlayModeStateChange.ExitingEditMode || state == PlayModeStateChange.ExitingPlayMode;
        if (active == null || active.phase != Phase.SwitchingPlayMode) return;
        bool targetPlaying = active.request.action == "play";
        if ((targetPlaying && state == PlayModeStateChange.EnteredPlayMode) || (!targetPlaying && state == PlayModeStateChange.EnteredEditMode)) {
            SetPhase(Phase.PlayModeEntered);
        }
    }

    static bool IsChangingPlayMode() {
        return playModeTransition || EditorApplication.isPlaying != EditorApplication.isPlayingOrWillChangePlaymode;
    }

    static void AdvanceOperation(bool stable) {
        if (active.phase != Phase.Finished && UtcMilliseconds() >= active.deadline) {
            var message = active.phase == Phase.AwaitingCompileReload
                ? "Compilation finished without an observed assembly reload before the editor deadline."
                : "The editor did not confirm the operation before its deadline.";
            Finish("unconfirmed", message);
        }
        if (stable) {
            if (active.phase == Phase.CompileReloaded) {
                Finish("completed", "Script compilation, assembly reload, and a stable editor update were observed.");
            } else if (active.phase == Phase.PlayModeEntered || active.phase == Phase.PlayModeAlreadyAtTarget || active.phase == Phase.ResumingPlayMode) {
                ConfirmPlayMode();
            }
        }
        if (active.phase == Phase.Finished && PublishReply(active.reply)) {
            active = null;
            SessionState.EraseString(ActiveKey);
            compilationContext = null;
        }
    }

    static void ConfirmPlayMode() {
        bool targetPlaying = active.request.action == "play";
        if (EditorApplication.isPlaying != targetPlaying || (targetPlaying && EditorApplication.isPaused)) return;
        string message;
        switch (active.phase) {
            case Phase.ResumingPlayMode:
                message = "The editor resumed Play Mode and is unpaused.";
                break;
            case Phase.PlayModeAlreadyAtTarget:
                message = targetPlaying ? "The editor was already playing and unpaused." : "The editor was already in Edit Mode.";
                break;
            default:
                message = targetPlaying ? "The editor entered Play Mode and is unpaused." : "The editor entered Edit Mode.";
                break;
        }
        Finish("completed", message);
    }

    static void SetPhase(Phase phase) {
        active.phase = phase;
        PersistOperation();
    }

    static void PersistOperation() {
        SessionState.SetString(ActiveKey, JsonUtility.ToJson(active));
    }

    static void Finish(string status, string message) {
        CompleteReply(active.reply, status, message);
        SetPhase(Phase.Finished);
    }

    static OperationReply NewReply(OperationRequest request) {
        return new OperationReply { id = request.id, action = request.action, pid = EditorPid };
    }

    static void CompleteReply(OperationReply reply, string status, string message) {
        reply.status = status;
        reply.success = status == "completed";
        reply.message = message;
        reply.isPlaying = EditorApplication.isPlaying;
        reply.isPaused = EditorApplication.isPaused;
    }

    static void Reject(OperationRequest request, string message) {
        var reply = NewReply(request);
        CompleteReply(reply, "failed", message);
        if (!PublishReply(reply)) pendingRejections.Add(reply);
    }

    static void FlushRejections() {
        for (int i = pendingRejections.Count - 1; i >= 0; i--) {
            if (PublishReply(pendingRejections[i])) pendingRejections.RemoveAt(i);
        }
    }

    static void RecoverClaims() {
        foreach (var file in FindFiles("*" + ClaimSuffix)) {
            OperationRequest request;
            try {
                request = JsonUtility.FromJson<OperationRequest>(File.ReadAllText(file));
            } catch (IOException) { continue; }
            catch (UnauthorizedAccessException) { continue; }
            catch (ArgumentException) { continue; }
            if (!TargetsThisEditor(request) || Path.GetFileName(file) != request.id + ClaimSuffix) continue;
            if ((active != null && active.request.id == request.id) || pendingRejections.Exists(reply => reply.id == request.id)) continue;
            var recovered = NewReply(request);
            CompleteReply(recovered, "unconfirmed", "The editor lost tracking of the claimed request during an assembly reload.");
            PublishReply(recovered);
        }
    }

    static bool TargetsThisEditor(OperationRequest request) {
        return request != null && request.pid == EditorPid && request.creationDate == EditorCreationDate && Guid.TryParseExact(request.id, "N", out _);
    }

    static long UtcMilliseconds() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }
    static string OperationFile(string id, string suffix) { return Path.Combine(Root, id + suffix); }

    static string[] FindFiles(string pattern) {
        try { return Directory.GetFiles(Root, pattern); }
        catch (IOException) { return Array.Empty<string>(); }
        catch (UnauthorizedAccessException) { return Array.Empty<string>(); }
    }

    static void WriteProgress(string status, string message) {
        var progress = new Progress { id = active.request.id, action = active.request.action, pid = EditorPid, status = status, message = message };
        WriteAtomic(OperationFile(progress.id, ".progress.json"), JsonUtility.ToJson(progress), true);
    }

    static bool PublishReply(OperationReply reply) {
        if (!WriteAtomic(OperationFile(reply.id, ".response.json"), JsonUtility.ToJson(reply), false)) return false;
        TryDelete(OperationFile(reply.id, ClaimSuffix));
        return true;
    }

    static bool WriteAtomic(string target, string json, bool replace) {
        if (!replace && File.Exists(target)) return true;
        string temp = target + ".tmp";
        try {
            File.WriteAllText(temp, json);
            if (replace && File.Exists(target)) File.Replace(temp, target, null);
            else File.Move(temp, target);
            return true;
        } catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
        finally { TryDelete(temp); }
    }

    static void TryDelete(string file) {
        try { File.Delete(file); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    static void ScanLegacyRequests() {
        foreach (var file in Directory.GetFiles(Root, "*.request.json")) {
            Request request = null;
            try {
                request = JsonUtility.FromJson<Request>(File.ReadAllText(file));
                if (request != null && request.action == "ready" && EditorApplication.timeSinceStartup - stableSince < 2) continue;
                File.Delete(file);
                if (request == null || !Guid.TryParseExact(request.id, "N", out _) || Path.GetFileName(file) != request.id + ".request.json") continue;
                if (request.expires < UtcMilliseconds()) continue;
                if (request.action == "ready") { Write(request.id, true, "Editor update loop ready; MCP connectivity not checked."); continue; }
                bool close = request.action == "close";
                if (request.action == "save" || close) {
                    if (EditorApplication.isPlayingOrWillChangePlaymode) throw new Exception("Stop Play mode before saving or closing.");
                    for (int i = 0; i < EditorSceneManager.sceneCount; i++) {
                        var scene = EditorSceneManager.GetSceneAt(i);
                        if (scene.isLoaded && string.IsNullOrEmpty(scene.path)) throw new Exception("Unnamed scene: save it to an explicit path in the editor first.");
                    }
                    if (PrefabStageUtility.GetCurrentPrefabStage() != null) throw new Exception("Exit Prefab Mode before saving or closing.");
                    if (!EditorSceneManager.SaveOpenScenes()) throw new Exception("Saving scenes failed; editor remains open.");
                    AssetDatabase.SaveAssets();
                    foreach (var asset in Resources.FindObjectsOfTypeAll<UnityEngine.Object>())
                        if (asset != null && EditorUtility.IsPersistent(asset) && EditorUtility.IsDirty(asset) && AssetDatabase.GetAssetPath(asset).StartsWith("Assets/", StringComparison.Ordinal)) throw new Exception("An asset remains dirty: " + AssetDatabase.GetAssetPath(asset) + " (" + asset.name + "); editor remains open.");
                    for (int i = 0; i < EditorSceneManager.sceneCount; i++) if (EditorSceneManager.GetSceneAt(i).isDirty) throw new Exception("A scene remains dirty; editor remains open.");
                } else if (request.action == "enable") {
                    Type server = null;
                    foreach (var assembly in AppDomain.CurrentDomain.GetAssemblies()) { server = assembly.GetType("McpUnity.Unity.McpUnityServer"); if (server != null) break; }
                    if (server == null) throw new Exception("CoderGamester is not compiled yet.");
                    var settings = server.Assembly.GetType("McpUnity.Unity.McpUnitySettings");
                    var settingsInstance = settings.GetProperty("Instance").GetValue(null);
                    settings.GetMethod("LoadSettings").Invoke(settingsInstance, null);
                    var instance = server.GetProperty("Instance").GetValue(null);
                    server.GetMethod("StartServer").Invoke(instance, null);
                } else throw new Exception("Unsupported request.");
                Write(request.id, true, close ? "Saved; normal exit requested." : "Operation completed.");
                if (close) { EditorApplication.delayCall += () => {
                    if (EditorApplication.isPlayingOrWillChangePlaymode || EditorApplication.isCompiling) return;
                    for (int i = 0; i < EditorSceneManager.sceneCount; i++) if (EditorSceneManager.GetSceneAt(i).isDirty) return;
                    AssetDatabase.SaveAssets();
                    EditorApplication.Exit(0);
                }; return; }
            } catch (Exception error) { if (request != null && Guid.TryParseExact(request.id, "N", out _)) Write(request.id, false, error.Message); }
        }
    }

    static void Write(string id, bool success, string message) {
        var target = Path.Combine(Root, id + ".response.json");
        File.WriteAllText(target + ".tmp", JsonUtility.ToJson(new Reply { id = id, success = success, message = message, pid = EditorPid }));
        File.Move(target + ".tmp", target);
    }
}
}
