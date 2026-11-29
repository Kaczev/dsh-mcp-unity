---
name: unity-ui-and-input
description: Use for Unity or Tuanjie runtime and editor UI, uGUI and UI Toolkit layout, input bindings, focus, and navigation.
---

# Build UI and verify input

Load `unity` in this agent and confirm the target with `unity-project-context`. Inspect the screen, scripts and assets, engine and package versions, and existing input configuration.

## Follow the existing UI and input setup

Use the requested UI framework or preserve the project's existing one. Do not add a framework or switch input backends without agreement. For uGUI, inspect the Canvas and [RectTransform anchors and pivots](https://docs.unity3d.com/2022.3/Documentation/Manual/UIBasicLayout.html), layout-driven values, scaling, and raycast targets. For UI Toolkit, inspect the visual hierarchy, styles, panel settings, and resolved layout.

For runtime input, check **Active Input Handling**, then trace the active device, bindings and action map through the module or panel to the control. Do not infer the backend from an installed package. Check the version-specific [UI Toolkit event setup](https://docs.unity3d.com/2022.3/Documentation/Manual/UIE-Runtime-Event-System.html): Unity 2022.3's legacy-only UI Toolkit setup needs no scene EventSystem, while its Input System setup does. Verify the target editor's setup before adding a module or EventSystem.

Give UI state and callback subscriptions a clear owner. Bind and unbind callbacks at that owner's lifetime boundaries. Preserve unrelated styles and prefab overrides. For visual design, follow the session's design-skill requirements; a mockup does not verify the Unity implementation.

## Test controls and layout separately

Exercise the actual requested pointer, keyboard, touch, or controller path in its intended mode. Confirm focus and navigation where relevant, then verify the downstream result; invoking a callback directly doesn't test input routing. Inspect clipping, readability, hit targets, and state changes at the requested sizes, scales, and safe areas. A screenshot checks appearance, not input behavior.

Use `unity-verification-and-recovery` for Play state, console checks, and persistent readback. Say which devices, layouts, and interactions were not exercised.
