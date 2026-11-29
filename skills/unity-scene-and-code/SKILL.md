---
name: unity-scene-and-code
description: Use to edit Unity or Tuanjie scenes, GameObjects, Transforms, components, prefabs, or C# without losing unsaved work or serialized references.
---

# Edit scenes and code

Load `unity` in this agent, verify the target with `unity-project-context`, and check the available editor tool schemas before writing.

## Objects and components

Read the hierarchy, relevant component values, and prefab relationship. `mcp__unity__get_gameobject` with `includeComponentProperties:true` returns supported properties; omitted or skipped values need another read path. For object-targeted writes, use exactly one of `instanceId` or `objectPath`. Use a fresh ID for inactive or ambiguous objects; find the new ID after duplication.

- With `unity_transform`, choose local or world position and rotation; scale is local. Use `mcp__unity__reparent_gameobject` separately: specify `newParent` or `newParentId`, or `newParent:null` for the scene root. The adapter preserves world placement; set any requested local values afterward. Verify the parent and Transform.
- `mcp__unity__update_component` can add a missing component or leave partial edits on failure. Its object references use asset paths, not scene instance IDs. Check the fields after the call, even on error. Batches take raw upstream arguments; upstream Undo is not a transaction. Inspect effects before retrying.
- Distinguish prefab assets from instance overrides. Check other consumers before editing the source; verify both the source and the intended instance.

## Scenes and persistence

Read loaded scenes and dirty flags with `unity_scene` `info`; check editor mode separately. `create` uses Single mode even with `makeActive:false`. Use `load` with `additive:true` to keep open scenes. Non-additive `load` and `unload` may close scenes without checking that a save succeeded. Verify any needed save first. `delete` closes without saving, removes the Build Settings entry, and deletes the scene asset; use `unload` if you only mean to close a scene.

`save` targets the active scene. `scenePath` requires `saveAs:true` and is a destination, not a selector. The pinned upstream hardcodes `.unity` for `create` and Save As; use [Tuanjie's native scene workflow](https://docs.unity.cn/cn/tuanjiemanual/Manual/scenes-working-with.html) when the project expects `.scene`. Don't choose an unnamed scene's destination for the user. For all loaded named scenes and modified assets, use the explicit-project save in `unity-project-context`.

## Scripts and serialized references

Follow existing assembly and lifecycle boundaries. Separate Inspector configuration, wired dependencies, and runtime state; keep Editor-only code out of runtime assemblies. Make initialization explicit rather than relying on the order of different objects' [`Awake` calls](https://docs.unity3d.com/2022.3/Documentation/ScriptReference/MonoBehaviour.Awake.html). Preserve serialized field names or use a supported migration such as [`FormerlySerializedAs`](https://docs.unity3d.com/2022.3/Documentation/ScriptReference/Serialization.FormerlySerializedAsAttribute.html).

Use editor serialization and keep [`.meta` files](https://docs.unity3d.com/2022.3/Documentation/Manual/AssetMetadata.html) with their assets. For an unavoidable YAML repair, preserve originals, trace GUID and fileID references, and reimport and verify bindings. After code changes, check import, compilation, and new errors before testing behavior with `unity-verification-and-recovery`.
