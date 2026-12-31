# frozen_string_literal: true

require_relative "census"

# Applies the edits of a rename that is called safe, and looks at what every name means afterwards.
class Renames
  COPIES = 5
  APART = {
    "reader" => "a reader loses its variable", "override" => "an override loses its name",
    "file" => "the file name promises the old constant"
  }.freeze

  def initialize(project, before)
    @project = project
    @before = before
    @files = before["files"]
    @texts = @files.map { |file| project["files"][file] }
    @census = {}
    @loads = 0
    sets = {}
    @sets = before["sites"].map { |site| sets[site["targets"]] ||= sets.size }
    @lists = sets.keys
  end

  def verdicts
    @copies = Queue.new
    COPIES.times { |i| @copies << Copy.new("/work/copy#{i}", @project) }
    @output = with_copy(&:ask)["output"] if @project["run"]
    waiting = Queue.new
    @project["renames"].each_with_index { |group, i| waiting << [group, i] }
    waiting.close
    warn "#{@project["id"]}: #{waiting.size} groups of renames"
    started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    result = []
    workers = Array.new(COPIES) do
      Thread.new do
        while (group, i = waiting.pop)
          result[i] = judge(group)
        end
      end
    end
    workers.each(&:join)
    warn "judged in #{(Process.clock_gettime(Process::CLOCK_MONOTONIC) - started).round} s, #{@loads} loads"
    result
  end

  private

  def with_copy
    copy = @copies.pop
    yield copy
  ensure
    @copies << copy
  end

  # The answers themselves refuse a rename that leaves a use behind, and the parser alone judges local variables.
  # Only what is left has to load the project.
  def judge(group)
    found = {}.compare_by_identity
    local, other = group.partition { |rename| rename["edits"].all? { |edit| site_at(edit["start"]) && only_local?(edit["start"]) } }
    other.each { |rename| from_answers(rename)&.then { |verdict| found[rename] = verdict } }
    left = other.reject { |rename| found.dig(rename, :verdict) == "falseSafe" }
    [local, left].reject(&:empty?).each do |part|
      part.zip(isolate(part)) { |rename, verdict| found[rename] = verdict if found[rename].nil? || verdict[:verdict] == "falseSafe" }
    end

    group.map { |rename| found[rename] }
  end

  def from_answers(rename)
    edited = rename["edits"].to_h { |edit| [edit["start"], true] }
    doubt = false
    (@named ||= @before["sites"].group_by { |site| site["name"] }).fetch(rename["name"], []).each do |site|
      at, targets = site.values_at("at", "targets")
      next doubt = true if site["unknown"] && targets.empty?

      hit = targets.count { |target| edited.key?(target) }
      if site["unknown"]
        doubt = true
        return wrong("a call that ran loses its method", binding: at) if edited.key?(at) != hit.positive?
      elsif hit != (edited.key?(at) ? [targets.size, 1].max : 0)
        return wrong("a use and its declaration part", binding: at)
      end
    end
    @before["relations"].each do |kind, sites, others|
      next if sites.any? { |at| edited.key?(at) } == others.any? { |at| edited.key?(at) }

      return wrong(APART[kind], binding: sites.first)
    end
    doubt ? { verdict: "unknown", why: "a receiver is unknown" } : nil
  end

  # A group that fails is split, so that no rename answers for another one.
  def isolate(group)
    verdict = check(group)
    return [verdict] * group.size if verdict[:verdict] == "equivalent" || group.one?

    warn "split #{group.size}: #{verdict[:why]} #{verdict[:errors].to_a.first.to_h[:message].to_s[0, 90]}#{verdict[:binding]&.then { |at| "#{@files[at[0]]}:#{at[1]} #{site_at(at)&.name}" }}"
    # The error text often names what is missing. Without those renames, the others mostly pass together.
    text = verdict[:errors].to_a.map { |error| error[:message] }.join(" ")
    suspects = group.select { |rename| text.match?(/(?<![\w@])#{Regexp.union(rename["name"], rename["next"])}(?!\w)/) }
    if suspects.any? && suspects.size < group.size
      found = {}.compare_by_identity
      [suspects, group.reject { |rename| suspects.any? { |suspect| suspect.equal?(rename) } }].each { |part| part.zip(isolate(part)) { |rename, each| found[rename] = each } }
      return group.map { |rename| found[rename] }
    end
    group.each_slice((group.size / 2.0).ceil).flat_map { |half| isolate(half) }
  end

  def wrong(why, **detail) = { verdict: "falseSafe", why:, **detail }

  def check(group)
    edits = group.flat_map { |rename| rename["edits"] }
    return wrong("no edits") if edits.empty?

    changed = {}
    edits.group_by { |edit| edit["start"][0] }.each do |file, list|
      changed[file] = change(@texts[file], list) or return wrong("edit does not name written text")
    end
    edited = edits.to_h { |edit| [edit["start"], edit["after"]] }
    by_line = edits.group_by { |edit| edit["start"][0, 2] }
    moved = ->(at) { move(at, by_line) }
    broken = changed.filter_map { |file, text| syntax(file, text, edited, moved) }.first
    return broken if broken
    return { verdict: "equivalent" } if edits.all? { |edit| only_local?(edit["start"]) }

    after = with_copy do |copy|
      names = changed.transform_keys { |file| @files[file] }
      copy.write_all(names)
      @loads += 1
      warn "load #{@loads}: #{edits.size} edits, #{group.size} renames"
      copy.ask
    ensure
      copy.write_all(changed.to_h { |file, _| [@files[file], @texts[file]] })
    end
    compare(after, moved, edits.to_h { |edit| edit.values_at("after", "before") })
  end

  # Where a place is after the edits. All edits stay in their line.
  def move(at, by_line)
    file, line, column = at
    shift = (by_line[[file, line]] || []).sum { |edit| edit["start"][2] < column ? units(edit["after"]) - units(edit["before"]) : 0 }
    [file, line, column + shift]
  end

  def units(text) = text.encode(Encoding::UTF_16LE).bytesize / 2

  def change(text, edits)
    lines = text.lines.map { |line| line.encode(Encoding::UTF_16LE) }
    edits.sort_by { |edit| edit["start"] }.reverse_each do |edit|
      _, line, column = edit["start"]
      before, after = edit.values_at("before", "after").map { |each| each.encode(Encoding::UTF_16LE) }
      return if after.include?("\n".encode(Encoding::UTF_16LE)) || edit["end"] != [edit["start"][0], line, column + units(edit["before"])]
      return unless lines[line - 1]&.byteslice((column - 1) * 2, before.bytesize) == before

      lines[line - 1] = lines[line - 1].byteslice(0, (column - 1) * 2) + after + lines[line - 1].byteslice((column - 1) * 2 + before.bytesize..)
    end
    lines.map { |line| line.encode(Encoding::UTF_8) }.join
  end

  def census(file) = @census[file] ||= Census.new(@files[file], @texts[file])

  # The parser alone finds a captured variable, or a call that has become one.
  def syntax(file, text, edited, moved)
    old = census(file).sites
    after = Census.new(@files[file], text)
    return wrong("syntax error", errors: [{ file: @files[file], message: after.errors.first.join(": ") }]) if after.errors.any?
    return wrong("written name disappeared") if old.size != after.sites.size

    old.zip(after.sites) do |one, other|
      at = [file, *one.at]
      return wrong("written name disappeared", binding: at) if moved.(at) != [file, *other.at]
      next if one.role == other.role && same_variable?(file, one, other, moved)

      return wrong("target changed", binding: at)
    end
    edited.each_key { |at| return wrong("edit does not name written text", binding: at) if at[0] == file && !site_at(at) }
    nil
  end

  def same_variable?(file, one, other, moved)
    return one.variable.nil? && other.variable.nil? unless one.variable && other.variable

    one.variable.writes.map { |site| moved.([file, *site.at]) } == other.variable.writes.map { |site| [file, *site.at] }
  end

  def site_at(at) = ((@places ||= {})[at[0]] ||= census(at[0]).sites.to_h { |site| [site.at, site] })[at.drop(1)]

  def only_local?(at)
    site = site_at(at)
    site.variable && !site.variable.keyword && site.symbol.nil?
  end

  def compare(after, moved, names)
    known = @before["errors"].map { |error| error.first(2) }
    # The same error can name what is renamed.
    old = names.sort_by { |name, _| -name.size }
    # A file that the project has but the engine never got cannot count against its rename.
    errors = after["errors"].reject { |_, _, from| @project["others"].key?(from) }
    errors = errors.reject { |file, message| known.include?([file, old.inject(message) { |text, (now, was)| text.gsub(now, was) }]) }
    return wrong("load error", errors: errors.first(3).map { |file, message| { file:, message: } }) if errors.any?
    return wrong("generated program changed") if @project["run"] && after["output"] != @output

    now = after["sites"].to_h { |site| [site["at"], site] }
    doubt = false
    same = Hash.new { |hash, (was, is)| hash[[was, is]] = @lists[was].map(&moved).sort == after["sets"][is] }
    @before["sites"].each_with_index do |old, i|
      at = old["at"]
      next if old["unknown"]

      new = now[moved.(at)]
      next doubt = at if new["unknown"]
      return wrong("target changed", binding: at) unless same[[@sets[i], new["targets"]]]
    end
    doubt ? { verdict: "unknown", why: "a name is undecided afterwards", binding: doubt } : { verdict: "equivalent" }
  end
end
