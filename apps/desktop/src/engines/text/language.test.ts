import { describe, it, expect } from "vitest";
import { detectLanguage } from "./language";

const lang = (name: string, first = "") => detectLanguage(name, first)?.name ?? null;

describe("language detection", () => {
  it("knows common languages by extension", () => {
    for (const [f, n] of [
      ["a.py", "Python"], ["a.rs", "Rust"], ["a.go", "Go"], ["a.ts", "TypeScript"], ["a.tsx", "TSX"], ["a.java", "Java"],
      ["a.cs", "C#"], ["a.cpp", "C++"], ["a.kt", "Kotlin"], ["a.swift", "Swift"], ["a.dart", "Dart"], ["a.ps1", "PowerShell"],
      ["a.sql", "SQL"], ["a.yml", "YAML"], ["a.toml", "TOML"], ["a.lua", "Lua"], ["a.r", "R"], ["a.php", "PHP"],
    ]) expect(lang(f), f).toBe(n);
  });

  it("colours languages without a highlighter of their own like their closest relative, under their own name (#15)", () => {
    expect(lang("mix.exs")).toBe("Elixir");
    expect(lang("main.zig")).toBe("Zig");
    expect(lang("app.csproj")).toBe("MSBuild project");
    expect(lang("setup.ini")).toBe("INI");
    expect(lang("build.bat")).toBe("Batch");
    expect(lang("build.gradle")).toBe("Gradle");
    expect(lang("main.tf")).toBe("Terraform");
    expect(lang("App.svelte")).toBe("Svelte");
  });

  it("knows files by their whole name", () => {
    expect(lang("Dockerfile")).toBe("Dockerfile");
    expect(lang("CMakeLists.txt")).toBe("CMake");
    expect(lang("Gemfile")).toBe("Ruby");
    expect(lang(".bashrc")).toBe("Shell");
    expect(lang("Makefile")).toBe("Makefile");
  });

  it("recognises files without a telling name by how they start", () => {
    expect(lang("deploy", "#!/usr/bin/env python3")).toBe("Python");
    expect(lang("run", "#!/bin/bash")).toBe("Shell");
    expect(lang("page", "<?php echo 1;")).toBe("PHP");
    expect(lang("index", "<!DOCTYPE html>")).toBe("HTML");
    expect(lang("data", '{"a": 1}')).toBe("JSON");
  });

  it("does not trip over names of built-in object properties (#13)", () => {
    expect(lang("toString")).toBeNull();
    expect(lang("notes.constructor")).toBeNull();
    expect(lang("x.__proto__")).toBeNull();
  });

  it("leaves anything else as plain text", () => {
    expect(lang("notes.unknownext", "hello")).toBeNull();
    expect(lang("README", "hello")).toBeNull();
  });
});
