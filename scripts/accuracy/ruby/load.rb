# frozen_string_literal: true

require "json"
require_relative "verdicts"

# Loads one project in this process, runs its tests in a copy of the process, and writes the verdicts.
project = JSON.parse(File.read(ARGV[0]))
output = ARGV[1]
ARGV.clear
# Every library is on the path, in one version. Nothing resolves or installs one.
$LOAD_PATH.unshift(*Gem::Specification.latest_specs.reject(&:default_gem?).flat_map(&:full_require_paths))
$LOAD_PATH.unshift(File.join(__dir__, "stand-ins"), File.join(World::ROOT, "lib"))
module Kernel
  alias require gem_original_require
  private :require
  def gem(*) = true
  # A file that gives up must not end the judge.
  def exit!(*) = raise(SystemExit)
end

files = project["files"].to_h { |file| [file, Census.new(file, File.read(file))] }
world = World.new(files)
RubyVM.keep_script_lines = true
printed = "#{World::ROOT.chomp("/")}.output"
screen = $stdout.dup
$stdout.reopen(printed, "w") if project["run"]
world.record do
  script = project["boot"].join("\n")
  world.attempt("boot") { eval(script, TOPLEVEL_BINDING, "boot") } unless script.empty?
  loaded = $LOADED_FEATURES.to_h { |file| [file, true] }
  files.each_key do |file|
    path = File.join(World::ROOT, file)
    next if loaded[path] || !file.end_with?(".rb") || (project["load"] && !file.match?(project["load"]))

    world.attempt(file) { require path }
  end
  world.load_waiting
end
$stdout.flush
$stdout.reopen(screen)
World.current = nil
world.run_tests(project["tests"].join("\n")) if project["tests"].any?
data = Verdicts.new(world, complete: project["run"]).answers
files.each { |file, census| data[:errors] << [file, "syntax: #{census.errors.first.join(": ")}"] if census.errors.any? }
data[:output] = File.read(printed) if project["run"]
File.write(output, JSON.generate(data))
$stdout.flush
$stderr.flush
# Tests register what runs at exit.
Process.exit!(0)
