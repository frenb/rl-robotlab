using System;
using System.IO;
using Mujoco;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class JetRacerMuJoCoSetup
{
    private const string SourceScenePath = "Assets/Scenes/real2sim-home-track.unity";
    private const string TargetScenePath = "Assets/Scenes/real2sim-home-track-mujoco.unity";
    private const string CsiRtGuid = "ce046049c1c54d34fa09a8c4d7ba5410";

    [MenuItem("Tools/JetRacer MuJoCo/Build Scene")]
    public static void BuildScene()
    {
        string exportXml = Path.Combine(Path.GetTempPath(), "jetracer_mjcf_export", "jetracer_mujoco.xml");
        if (!File.Exists(exportXml))
        {
            throw new FileNotFoundException($"Exported MJCF XML not found at {exportXml}");
        }

        // Open baseline v13 home-track scene and immediately save as a dedicated MuJoCo scene.
        var scene = EditorSceneManager.OpenScene(SourceScenePath, OpenSceneMode.Single);
        EditorSceneManager.SaveScene(scene, TargetScenePath);

        // Clean any prior MuJoCo objects if re-running.
        DestroyExisting("MjScene");
        DestroyExisting("JetRacerMuJoCoCar");
        DestroyExisting("JetRacerMuJoCoModel");
        foreach (var mj in UnityEngine.Object.FindObjectsByType<MjScene>(FindObjectsSortMode.None))
            UnityEngine.Object.DestroyImmediate(mj.gameObject);
        foreach (var gs in UnityEngine.Object.FindObjectsByType<MjGlobalSettings>(FindObjectsSortMode.None))
            UnityEngine.Object.DestroyImmediate(gs.gameObject);

        // Create MjScene singleton.
        var mjSceneGo = new GameObject("MjScene");
        mjSceneGo.AddComponent<MjScene>();

        // Import the MuJoCo JetRacer XML + STL meshes + materials.
        var importer = new MjImporterWithAssets();
        GameObject mjModelRoot = importer.ImportFile(exportXml);
        if (mjModelRoot == null)
        {
            throw new InvalidOperationException("MjImporterWithAssets.ImportFile returned null.");
        }
        mjModelRoot.name = "JetRacerMuJoCoModel";

        // Configure imported visuals, collision geoms, and any imported camera tags.
        int carVisualLayer = LayerMask.NameToLayer("CarVisual");
        if (carVisualLayer < 0) carVisualLayer = 8;

        foreach (var rend in mjModelRoot.GetComponentsInChildren<MeshRenderer>(true))
        {
            if (rend.gameObject.name.Contains("collision"))
            {
                rend.enabled = false;
            }
            else
            {
                rend.gameObject.layer = carVisualLayer;
                rend.enabled = true;
            }
        }
        foreach (var cam in mjModelRoot.GetComponentsInChildren<Camera>(true))
        {
            UnityEngine.Object.DestroyImmediate(cam);
        }

        // Configure Real2SimCourse at 1:1 SI meters with MuJoCo floor/fence geoms.
        var course = UnityEngine.Object.FindFirstObjectByType<Real2SimCourse>();
        if (course == null)
        {
            throw new InvalidOperationException("Real2SimCourse not found in scene.");
        }
        course.scaleToCar = false;
        course.scale = 1.0f;
        course.trackY = 0f;
        course.wallThickness = 0.015f;
        course.defaultPanelHeight = 0.35f;
        course.showBarriers = true;
        course.wallColor = new Color(0.64f, 0.65f, 0.67f, 0.45f);
        course.floorColor = new Color(0.58f, 0.48f, 0.38f, 1f);
        course.innerBarrierSource = Real2SimCourse.InnerBarrierSource.Explicit;
        course.innerBarrierRect = new Vector4(0.63f, 0.63f, 2.57f, 2.17f);
        course.innerBarrierInset = 0f;
        course.innerBarrierScale = 1.0f;
        course.centerlineFromFences = true;
        course.goalSpacing = 0.3f;
        course.goalHeight = 0.085f;
        course.goalTriggerHeight = 0.25f;
        course.goalGateThickness = 0.03f;
        course.showGoals = false;
        course.enableMujocoPhysics = true;
        course.showFencePosts = true;
        course.Generate();

        // Build the persistent Unity car wrapper synced to MuJoCo base_link.
        var sim = UnityEngine.Object.FindFirstObjectByType<SimController>();
        var carGo = new GameObject("JetRacerMuJoCoCar");
        // Layer 2 (Ignore Raycast) so the car's own goal-trigger BoxCollider never intercepts
        // its lidar SphereCasts (layerMask = 1 / Default) while still firing Goal triggers (layer 6).
        carGo.layer = 2;

        var rb = carGo.AddComponent<Rigidbody>();
        rb.isKinematic = true;
        rb.useGravity = false;

        var trigBox = carGo.AddComponent<BoxCollider>();
        trigBox.isTrigger = true;
        trigBox.size = new Vector3(0.195f, 0.148f, 0.243f);
        trigBox.center = new Vector3(0f, 0.042f, 0.075f);

        var rayOriginGo = new GameObject("RaycastOrigin");
        rayOriginGo.transform.SetParent(carGo.transform, false);
        rayOriginGo.transform.localPosition = new Vector3(0f, 0.10585f, 0.09622f);

        var csiGo = new GameObject("JetRacerCsiCamera");
        csiGo.transform.SetParent(carGo.transform, false);
        csiGo.transform.localPosition = new Vector3(0f, 0.07625f, 0.1701f);
        csiGo.transform.localRotation = Quaternion.Euler(9.8f, 0f, 0f);
        var csiCam = csiGo.AddComponent<Camera>();
        csiCam.nearClipPlane = 0.02f;
        csiCam.farClipPlane = 200f;
        csiCam.fieldOfView = 48.5f;
        csiCam.allowHDR = false;
        csiCam.allowMSAA = false;
        csiCam.cullingMask = ~(1 << carVisualLayer);
        string rtPath = AssetDatabase.GUIDToAssetPath(CsiRtGuid);
        if (!string.IsNullOrEmpty(rtPath))
        {
            csiCam.targetTexture = AssetDatabase.LoadAssetAtPath<RenderTexture>(rtPath);
        }
        csiGo.AddComponent<JetRacerCsiIntrinsics>();

        var mjDriver = carGo.AddComponent<MuJoCoCarDriver>();
        mjDriver.AutoWireIfNeeded();

        var cc = carGo.AddComponent<CarController>();
        cc.maxMotorTorque = 1f;
        cc.maxSteeringAngle = 17f;
        cc.rayCastEnabled = true;
        cc.showRaycastGizmos = false;
        cc.layerMask = 1; // Default layer (Curb fence panels)
        cc.raycastOrigin = rayOriginGo.transform;
        cc.sphereCastRadius = 0.0085f;
        cc.raycastDistance = 10.0f;
        cc.customRayLineWidth = 0.006f;
        cc.goalMarkerScale = 0.12f;
        cc.rb = rb;
        if (sim != null) cc.spherePrefab = sim.spherePrefab;

        // Place car cleanly at Goal-1 initial pose for Editor preview.
        var g1 = GameObject.Find("Goal-1");
        var g2 = GameObject.Find("Goal-2");
        if (g1 != null && g2 != null)
        {
            Vector3 p = g1.transform.position;
            p.y = mjDriver.spawnHeight;
            Vector3 dir = g2.transform.position - g1.transform.position;
            dir.y = 0f;
            Quaternion q = dir.sqrMagnitude > 1e-6f ? Quaternion.LookRotation(dir.normalized, Vector3.up) : Quaternion.identity;
            carGo.transform.SetPositionAndRotation(p, q);
            if (mjDriver.baseLink != null)
                mjDriver.baseLink.transform.SetPositionAndRotation(p, q * Quaternion.Euler(0f, -90f, 0f));
        }

        // Wire SimController.
        if (sim != null)
        {
            sim.mujocoCar = carGo;
            sim.carPrefab = null;
        }
        foreach (var bs in Resources.FindObjectsOfTypeAll<BootStrap>())
        {
            if (bs.gameObject.scene.IsValid())
                bs.carPrefab = null;
        }

        // Frame overhead Main Camera over the 3.20 x 2.80 m mat.
        var mainCam = GameObject.Find("Main Camera");
        if (mainCam != null)
        {
            mainCam.transform.SetPositionAndRotation(
                new Vector3(1.6f, 4.2f, 1.4f),
                Quaternion.Euler(90f, 0f, 0f));
            var cam = mainCam.GetComponent<Camera>();
            if (cam != null)
            {
                cam.nearClipPlane = 0.1f;
                cam.farClipPlane = 100f;
            }
        }

        EditorSceneManager.MarkSceneDirty(scene);
        EditorSceneManager.SaveScene(scene, TargetScenePath);
        AssetDatabase.SaveAssets();
        Debug.Log("[JetRacerMuJoCoSetup] Successfully built and saved " + TargetScenePath);
    }

    private static void DestroyExisting(string name)
    {
        var go = GameObject.Find(name);
        if (go != null) UnityEngine.Object.DestroyImmediate(go);
    }
}
