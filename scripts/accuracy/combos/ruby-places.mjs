// The same method and a decoy in every program: only the way to get the receiver changes.
// [what stands before, the receiver, what closes it, more members of the class]
const values = {
  constructor: ["", "Row.new(7)"],
  local: ["row = Row.new(7)", "row"],
  parenthesized: ["row = Row.new(7)", "(row)"],
  self: ["", "self"],
  implicitSelf: ["", ""],
  factory: ["", "Row.build"],
  factoryLocal: ["row = Row.build", "row"],
  helper: ["", "make_row"],
  parameter: ["", "given"],
  defaultArgument: ["", "standard"],
  keywordArgument: ["", "named"],
  instanceVariable: ["", "@row"],
  reader: ["", "row"],
  memoized: ["", "cached"],
  orAssign: ["row = nil", "(row ||= Row.new(7))"],
  constant: ["", "Row::FIRST"],
  each: ["[Row.new(7)].each do |row|", "row", "end"],
  map: ["[Row.new(7)].map do |row|", "row", "end"],
  eachWithIndex: ["[Row.new(7)].each_with_index do |row, _index|", "row", "end"],
  forLoop: ["for row in [Row.new(7)]", "row", "end"],
  arrayElement: ["rows = [Row.new(7)]", "rows[0]"],
  arrayFirst: ["rows = [Row.new(7)]", "rows.first"],
  hashValue: ["rows = { only: Row.new(7) }", "rows[:only]"],
  hashFetch: ["rows = { only: Row.new(7) }", "rows.fetch(:only)"],
  find: ["rows = [Row.new(7)]", "rows.find { |each| each.number == 7 }"],
  caseWhen: ["case given\n    when Row", "given", "end"],
  caseIn: ["case { row: given }\n    in { row: Row => found }", "found", "end"],
  isA: ["if given.is_a?(Row)", "given", "end"],
  safeNavigation: ["row = Row.new(7)", "row&"],
  ternary: ["", "(given ? given : Row.new(7))"],
  multipleAssignment: ["row, _other = Row.new(7), 1", "row"],
  lambdaParameter: ["check = lambda do |row|", "row", "end\n    check.call(given)"],
  tap: ["Row.new(7).tap do |row|", "row", "end"],
  struct: ["pair = Pair.new(Row.new(7), 1)", "pair.row"],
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
  attr_reader :number, :row

  def self.build = new(7)

  def initialize(number, row = nil)
    @number = number
    @row = row
  end

  def measure # @def measure
    number
  end

  def make_row = Row.new(7)
  def cached = @cached ||= Row.new(7)
  FIRST = new(7)
end
Pair = Struct.new(:row, :count)
`;
const decoy = `class Decoy
  def measure = -1
end
`;

export function* rubyPlaces() {
  for (const [id, [before, receiver, end = ""]] of Object.entries(values)) {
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

class Row
  def exercise(given, standard = Row.new(7), named: Row.new(7))
    sum = 0
    ${body}
    sum
  end
end

puts Row.new(7, Row.new(7)).exercise(Row.new(7)), Decoy.new.measure
`,
      },
    };
  }
}
