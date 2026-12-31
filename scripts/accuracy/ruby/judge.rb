# frozen_string_literal: true

require "fileutils"
require "json"
require "rbconfig"
require_relative "renames"

# A copy of one project. Each question gets a new process, because loading a project changes Ruby itself.
class Copy
  attr_reader :root

  def initialize(root, project)
    @root = root
    @project = project
    FileUtils.rm_rf(root)
    project["support"].each { |file, text| write(file, text.unpack1("m0")) }
    write_all(project["files"])
  end

  def write_all(files) = files.each { |file, text| write(file, text) }

  def ask(tests: [])
    request = "#{@root}.request.json"
    answer = "#{@root}.answer.json"
    asked = @project.slice("load", "boot", "run").merge("files" => @project["files"].keys, "tests" => tests)
    File.write(request, JSON.generate(asked))
    command = [RbConfig.ruby, "--disable-did_you_mean", File.join(__dir__, "load.rb"), request, answer]
    raise "The judge failed on #{@project["id"]}" unless system({ "JUDGE_ROOT" => @root }, *command, chdir: @root, out: :err)

    JSON.parse(File.read(answer))
  end

  private

  def write(file, text)
    target = File.join(@root, file)
    FileUtils.mkdir_p(File.dirname(target))
    File.binwrite(target, text)
  end
end

if $PROGRAM_NAME == __FILE__
  request = JSON.parse(File.read("request.json"))
  result = request["projects"].each_with_index.map do |project, i|
    case request["action"]
    when "answers" then Copy.new("/work/project", project).ask(tests: project["tests"]).except("output")
    when "rename" then Renames.new(project, request["before"][i]).verdicts
    else raise "Unknown judge action: #{request["action"]}"
    end
  end
  tools = { ruby: RUBY_DESCRIPTION, prism: Prism::VERSION, libraries: File.readlines("/opt/judge/gems.txt").size }
  puts JSON.generate({ tools:, result: })
end
