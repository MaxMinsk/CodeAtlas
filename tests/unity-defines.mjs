// Run with node tests/unity-defines.mjs. No Unity, network or target platform SDK required.
import {execFileSync} from 'node:child_process'
import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const dir=mkdtempSync(join(tmpdir(),'CodeAtlas defines '))
try{
  copyFileSync(new URL('../src/Unity/UnityDefines.cs',import.meta.url),join(dir,'UnityDefines.cs'))
  writeFileSync(join(dir,'NuGet.Config'),'<configuration><packageSources><clear /></packageSources></configuration>')
  writeFileSync(join(dir,'Check.csproj'),`<Project Sdk="Microsoft.NET.Sdk">
    <PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType>
    <ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable></PropertyGroup>
    <ItemGroup>
      <Reference Include="Microsoft.CodeAnalysis" HintPath="$(MSBuildSDKsPath)/../Roslyn/bincore/Microsoft.CodeAnalysis.dll" />
      <Reference Include="Microsoft.CodeAnalysis.CSharp" HintPath="$(MSBuildSDKsPath)/../Roslyn/bincore/Microsoft.CodeAnalysis.CSharp.dll" />
    </ItemGroup>
  </Project>`)
  writeFileSync(join(dir,'Program.cs'),`using System.Text.Json;
static void Check(bool ok,string name) { if (!ok) throw new Exception(name); }
const string editor="6000.1.2f1";
const string settings="""
PlayerSettings:
  scriptingDefineSymbols:
    Android: MOBILE
    Standalone: "FIRST;SECOND; !BROKEN"
  other:
    Standalone: UNRELATED
  activeInputHandler: 2
  apiCompatibilityLevelPerPlatform:
    Standalone: 6
  apiCompatibilityLevel: 3
""";
var common=UnityDefines.Base(editor,[settings],["EXTRA","FIRST"]);
foreach (string name in new[]{"UNITY_EDITOR","UNITY_6000_1_2","UNITY_2022_3_OR_NEWER","UNITY_6000_0_OR_NEWER",
    "FIRST","SECOND","EXTRA","ENABLE_INPUT_SYSTEM","ENABLE_LEGACY_INPUT_MANAGER","NET_STANDARD_2_1"})
    Check(common.Contains(name),name);
foreach (string name in new[]{"UNITY_6000_2_OR_NEWER","MOBILE","!BROKEN","UNRELATED","NET_4_6"})
    Check(!common.Contains(name),name);
Check(common.Distinct().Count()==common.Length,"deduplication");
Check(common.Contains(OperatingSystem.IsMacOS()?"UNITY_EDITOR_OSX":OperatingSystem.IsWindows()?"UNITY_EDITOR_WIN":"UNITY_EDITOR_LINUX"),"host");
var packages=new Dictionary<string,string> { ["pkg"]="2.1.0-pre.10", ["stable"]="2.1.0" };
var rules=new[] {
    ("pkg","","INSTALLED"), ("missing","","MISSING"), ("pkg","2.1.0-pre.2","PRERELEASE"),
    ("pkg","2.1.0","TOO_NEW"), ("stable","[2.1]","EXACT"), ("stable","(1.0,2.1)","OUTSIDE"),
    ("Unity","[2022.2.0,6000.1.2f1]","ENGINE"), ("Unity","[6000.1.2f2,)","FUTURE"),
    ("Unity","[6000.1.2b4,6000.2)","BETA"), ("pkg","garbage","INVALID")
};
var json=JsonSerializer.Serialize(new { versionDefines=rules.Select(t=>new { name=t.Item1, expression=t.Item2, define=t.Item3 }) });
var local=UnityDefines.ForAssembly(common,json,packages,editor);
Check(local.Except(common).ToHashSet().SetEquals(["INSTALLED","PRERELEASE","EXACT","ENGINE","BETA"]),"assembly-local versions");
bool Enabled(string asmdef) => UnityDefines.Enabled(asmdef,local);
Check(Enabled("""{"includePlatforms":["Editor"],"defineConstraints":["FIRST","MISSING || EXACT","!MISSING"]}"""),"constraints");
Check(!Enabled("""{"excludePlatforms":["Editor"]}"""),"excluded Editor");
Check(!Enabled("""{"includePlatforms":["Android"]}"""),"mobile-only");
Check(!Enabled("""{"defineConstraints":["FIRST","!EXACT"]}"""),"all constraints");
Check(!Enabled("""{"defineConstraints":["!FIRST || !MISSING"]}"""),"negative constraints");
Check(!Enabled("""{"defineConstraints":["FIRST ||"]}"""),"malformed");
Console.WriteLine("PASS: Unity Editor and Standalone settings, version defines, constraints and platforms");
`)
  execFileSync('dotnet',['run','--project',join(dir,'Check.csproj'),'-c','Release'],{stdio:'inherit',windowsHide:true})
}finally{rmSync(dir,{recursive:true,force:true,maxRetries:3})}
