// The same method and a decoy in every program: only the way to get the receiver changes.
// [what stands before, the receiver, what closes it, what the class of the caller is]
const values = {
  constructor: ["", "Row.new"],
  constructorArgument: ["", "Row.new(7)"],
  local: ["row = Row.new", "row"],
  localArgument: ["row = Row.new(7)", "row"],
  parenthesized: ["row = Row.new", "(row)"],
  self: ["", "self", "", "Report < Row"],
  implicitSelf: ["", "", "", "Report < Row"],
  reopened: ["row = Row.new", "row", "", "Row"],
  factory: ["", "Row.build"],
  factoryLocal: ["row = Row.build", "row"],
  helper: ["", "make_row"],
  parameter: ["", "given"],
  defaultArgument: ["", "standard"],
  keywordArgument: ["", "named"],
  instanceVariable: ["", "@row"],
  reader: ["", "row"],
  memoized: ["", "cached"],
  orAssign: ["row = nil", "(row ||= Row.new)"],
  constant: ["", "Row::FIRST"],
  each: ["[Row.new].each do |row|", "row", "end"],
  map: ["[Row.new].map do |row|", "row", "end"],
  eachWithIndex: ["[Row.new].each_with_index do |row, _index|", "row", "end"],
  forLoop: ["for row in [Row.new]", "row", "end"],
  arrayElement: ["rows = [Row.new]", "rows[0]"],
  arrayFirst: ["rows = [Row.new]", "rows.first"],
  hashValue: ["rows = { only: Row.new }", "rows[:only]"],
  hashFetch: ["rows = { only: Row.new }", "rows.fetch(:only)"],
  find: ["rows = [Row.new]", "rows.find { |each| each.number == 7 }"],
  caseWhen: ["case given\n    when Row", "given", "end"],
  caseIn: ["case { row: given }\n    in { row: Row => found }", "found", "end"],
  isA: ["if given.is_a?(Row)", "given", "end"],
  safeNavigation: ["row = Row.new", "row&"],
  ternary: ["", "(given ? given : Row.new)"],
  multipleAssignment: ["row, _other = Row.new, 1", "row"],
  lambdaParameter: ["check = lambda do |row|", "row", "end\n    check.call(given)"],
  tap: ["Row.new.tap do |row|", "row", "end"],
  struct: ["pair = Pair.new(Row.new, 1)", "pair.row"],
  dup: ["", "given.dup"],
};

const places = (call) =>
  [
    `sum += ${call}`,
    `local = ${call}`,
    "sum += local",
    `sum += 1 if ${call} == 7`,
    `sum += "#{${call}}".to_i`,
    `sum += [${call}, 1].max`,
    `sum += { size: ${call} }[:size]`,
    `sum += (${call}).abs`,
    `sum -= 1 unless ${call} > 6`,
    `sum += [1].sum { ${call} }`,
    `sum += ${call} while sum < 99`,
  ].map((line) => (line.includes(call) ? `${line} # @goto measure` : line));

const row = `class Row
  attr_reader :number

  def self.build = new

  def initialize(number = 7)
    @number = number
  end

  def measure # @def measure
    number
  end

  FIRST = new
end
Pair = Struct.new(:row, :count)
`;
const decoy = `class Decoy
  def measure = -1
end
`;

export function* rubyPlaces() {
  for (const [id, [before, receiver, end = "", caller = "Report"]] of Object.entries(values)) {
    const call = receiver ? `${receiver}.measure` : "measure";
    const body = [before, ...places(call), end].filter(Boolean).join("\n    ");
    yield {
      id: `program-ruby-${id}`,
      run: true,
      load: "^main",
      files: {
        "decoy.rb": decoy,
        "row.rb": row,
        "main.rb": `require_relative "row"
require_relative "decoy"

class ${caller}
  attr_reader :row

  def prepare
    @row = Row.new
    self
  end

  def make_row = Row.new
  def cached = @cached ||= Row.new

  def exercise(given, standard = Row.new, named: Row.new)
    sum = 0
    ${body}
    sum
  end
end

puts ${caller.split(" ")[0]}.new.prepare.exercise(Row.new), Decoy.new.measure
`,
      },
    };
  }
}
