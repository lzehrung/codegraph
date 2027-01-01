# frozen_string_literal: true

require "prism"

# Every written name of one file, with what Ruby's own parser says about it alone:
# the variable that a local name stands for, and the code around every other name.
class Census < Prism::Visitor
  # `at` is [line, column], both from 1, the column in UTF-16 units.
  Site = Struct.new(:at, :name, :role, :node, :context, :variable, :symbol, :outer)
  Variable = Struct.new(:parameter, :writes, :reads, :values, :keyword)
  # `node` opens the context. A block also has the call that takes it.
  Context = Struct.new(:kind, :node, :parent, :call, :constant)

  NAME = /\A[\p{L}_][\p{L}\p{M}\p{N}_]*[?!]?\z/
  # Words whose first arguments name the methods that they make.
  MAKERS = %i[define_method define_singleton_method alias_method attr attr_reader attr_writer attr_accessor].freeze
  attr_reader :sites, :contexts, :by_node, :errors, :comments

  def initialize(file, text)
    super()
    @file = file
    @lines = text.lines
    result = Prism.parse(text, filepath: file)
    @errors = result.errors.map { |error| [error.location.start_line, error.message] }
    @sites = []
    @by_node = {}
    @contexts = []
    @symbols = {}.compare_by_identity
    @assigned = {}.compare_by_identity
    @scopes = []
    @context = nil
    visit(result.value) if @errors.empty?
    @sites.sort_by!(&:at)
  end

  # Prism's own count of UTF-16 units starts at the first line of the file, for each name again.
  def place(location)
    before = @lines[location.start_line - 1].byteslice(0, location.start_column)
    [location.start_line, (before.ascii_only? ? before.size : before.encode(Encoding::UTF_16LE).bytesize / 2) + 1]
  end

  def visit_program_node(node) = within(:program, node) { super }

  def visit_class_node(node)
    opening(node.constant_path)
    visit(node.superclass)
    within(:class, node) { visit(node.body) }
  end

  def visit_module_node(node)
    opening(node.constant_path)
    within(:class, node) { visit(node.body) }
  end

  def visit_singleton_class_node(node)
    visit(node.expression)
    within(:class, node) { visit(node.body) }
  end

  def visit_def_node(node)
    visit(node.receiver)
    name = node.name_loc.slice.delete_suffix("=")
    add(node.name_loc, name, "method", node) if name.match?(NAME)
    within(:def, node) do
      visit(node.parameters)
      visit(node.body)
    end
  end

  def visit_block_node(node) = within(:block, node, @block_call, @assigned[@block_call]) { super }
  def visit_lambda_node(node) = within(:lambda, node, @argument_of) { super }

  # Parameters
  def visit_required_parameter_node(node) = bind(node.location, node.name, parameter: true)
  def visit_block_local_variable_node(node) = bind(node.location, node.name)

  def visit_optional_parameter_node(node)
    bind(node.name_loc, node.name, parameter: true)
    visit(node.value)
  end

  def visit_rest_parameter_node(node)
    bind(node.name_loc, node.name, parameter: true) if node.name_loc
  end
  alias visit_keyword_rest_parameter_node visit_rest_parameter_node
  alias visit_block_parameter_node visit_rest_parameter_node

  def visit_required_keyword_parameter_node(node)
    bind(node.name_loc, node.name, parameter: true, keyword: true)
    visit(node.value) if node.respond_to?(:value)
  end
  alias visit_optional_keyword_parameter_node visit_required_keyword_parameter_node

  # Local variables
  def visit_local_variable_read_node(node)
    variable = scope(node.depth)[node.name]
    return unless variable # `binding` and friends can make one that the text never binds

    variable.reads << node
    add(node.location, node.name.to_s, "local", node, variable:)
  end

  def visit_local_variable_target_node(node) = bind(node.location, node.name, depth: node.depth)

  def visit_local_variable_write_node(node)
    bind(node.name_loc, node.name, depth: node.depth, value: node.value)
    visit(node.value)
  end
  alias visit_local_variable_or_write_node visit_local_variable_write_node
  alias visit_local_variable_and_write_node visit_local_variable_write_node

  def visit_local_variable_operator_write_node(node)
    bind(node.name_loc, node.name, depth: node.depth)
    visit(node.value)
  end

  # Instance, class and global variables
  { instance: "instance", class: "class-variable", global: "global" }.each do |kind, role|
    define_method(:"visit_#{kind}_variable_read_node") do |node|
      add(node.location, node.name.to_s, role, node) unless kind == :global && !node.name.match?(/\A\$[\p{L}_]{2,}/)
    end
    define_method(:"visit_#{kind}_variable_target_node") { |node| add(node.location, node.name.to_s, role, node, symbol: :write) }
    %i[write or_write and_write operator_write].each do |form|
      define_method(:"visit_#{kind}_variable_#{form}_node") do |node|
        add(node.name_loc, node.name.to_s, role, node, symbol: :write)
        visit(node.value)
      end
    end
  end

  # Constants
  def visit_constant_read_node(node) = constant(node.location, node)
  def visit_constant_target_node(node) = constant(node.location, node, :write)

  def visit_constant_path_node(node, form = nil)
    visit(node.parent)
    constant(node.name_loc, node, form)
  end

  def visit_constant_path_target_node(node) = visit_constant_path_node(node, :write)

  def visit_constant_write_node(node)
    constant(node.name_loc, node, :write)
    assigned(node)
  end
  alias visit_constant_or_write_node visit_constant_write_node
  alias visit_constant_and_write_node visit_constant_write_node
  alias visit_constant_operator_write_node visit_constant_write_node

  def visit_constant_path_write_node(node)
    visit_constant_path_node(node.target, :write)
    assigned(node)
  end

  # Methods and symbols
  def visit_call_node(node)
    visit(node.receiver)
    name = node.message_loc&.slice&.delete_suffix("=")
    add(node.message_loc, name, "call", node) if name&.match?(NAME)
    arguments(node)
  end

  def visit_call_target_node(node)
    visit(node.receiver)
    add(node.message_loc, node.message_loc.slice, "call", node)
  end

  def visit_call_operator_write_node(node)
    visit_call_target_node(node)
    visit(node.value)
  end
  alias visit_call_or_write_node visit_call_operator_write_node
  alias visit_call_and_write_node visit_call_operator_write_node

  def visit_super_node(node) = arguments(node)

  def visit_forwarding_super_node(node)
    @block_call = node
    visit(node.block)
  end

  def visit_symbol_node(node)
    text = node.unescaped
    at = node.value_loc
    return unless at && text.valid_encoding? && at.slice == text

    form, call = @symbols[node]
    role = form == :label ? "label" : "symbol"
    add(at, text, role, node, symbol: form || :plain, outer: call) if text.match?(/\A(?:@@?|\$)?[\p{L}_][\p{L}\p{M}\p{N}_]*[?!]?\z/)
  end

  # `attr_reader "size"` makes the same method as `attr_reader :size`.
  def visit_string_node(node)
    form, call = @symbols[node]
    text = node.unescaped
    at = node.content_loc
    add(at, text, "symbol", node, symbol: form, outer: call) if form && at.slice == text && text.match?(NAME)
  end

  # `f(name:)` and `in {name:}` write a variable and a symbol with one token: the variable is the site.
  def visit_implicit_node(node)
    @implicit = true
    super
    @implicit = false
  end

  def visit_assoc_node(node)
    if node.value.is_a?(Prism::ImplicitNode)
      visit(node.value)
      site = @sites.last
      @symbols[node.key]&.then { |form, call| site.symbol, site.outer = [:shorthand, call] if form == :label }
    else
      super
    end
  end

  def visit_alias_method_node(node)
    @symbols[node.new_name] = [:alias, node]
    @symbols[node.old_name] = [:aliased, node]
    @by_node[node.node_id] = node
    super
  end

  def visit_undef_node(node)
    node.names.each { |name| @symbols[name] = [:aliased, node] }
    super
  end

  def visit_alias_global_variable_node(node)
    [node.new_name, node.old_name].each_with_index do |name, i|
      add(name.location, name.slice, "global", name, symbol: i.zero? ? :write : nil) if name.slice.match?(/\A\$[\p{L}_]{2,}/)
    end
  end

  private

  def within(kind, node, call = nil, constant = nil)
    outer = @context
    @context = Context.new(kind, node, outer, call, constant)
    @contexts << @context
    @scopes.push({})
    saved = [@block_call, @argument_of]
    @block_call = @argument_of = nil
    yield
  ensure
    @block_call, @argument_of = saved
    @scopes.pop
    @context = outer
  end

  def scope(depth) = @scopes[-1 - depth]

  def add(location, name, role, node, variable: nil, symbol: nil, outer: nil)
    site = Site.new(place(location), name, role, node, @context, variable, symbol, outer)
    @sites << site
    @by_node[node.node_id] = site unless role == "symbol" || role == "label"
    site
  end

  def bind(location, name, depth: 0, parameter: false, keyword: false, value: nil)
    variable = scope(depth)[name] ||= Variable.new(parameter, [], [], [], keyword)
    site = add(location, name.to_s, parameter ? "parameter" : "local", nil_node(location), variable:)
    variable.writes << site
    variable.values << value
  end

  # A binding is no expression, so it is never looked up by its node.
  Binding = Struct.new(:node_id)
  def nil_node(location) = Binding.new(-1 - location.start_offset)

  def constant(location, node, form = nil) = add(location, node.name.to_s, "constant", node, symbol: form)

  def opening(path)
    path.is_a?(Prism::ConstantPathNode) ? visit_constant_path_node(path, :open) : constant(path.location, path, :open)
  end

  def assigned(node)
    @assigned[node.value] = node
    visit(node.value)
  end

  def arguments(node)
    list = node.arguments&.arguments || []
    list.each { |argument| mark(argument, node) }
    saved = [@block_call, @argument_of]
    @argument_of = node
    visit(node.arguments)
    @argument_of = saved[1]
    block = node.block
    @symbols[block.expression] = [:block, node] if block.is_a?(Prism::BlockArgumentNode)
    @block_call = node
    visit(block)
    @block_call = saved[0]
  end

  def mark(argument, call)
    case argument
    when Prism::SymbolNode then @symbols[argument] = [:argument, call]
    when Prism::StringNode then @symbols[argument] = [:argument, call] if call.is_a?(Prism::CallNode) && MAKERS.include?(call.name)
    when Prism::ArrayNode then argument.elements.each { |element| mark(element, call) }
    when Prism::SplatNode then mark(argument.expression, call)
    when Prism::KeywordHashNode
      argument.elements.each { |pair| @symbols[pair.key] = [:label, call] if pair.is_a?(Prism::AssocNode) && pair.key.is_a?(Prism::SymbolNode) }
    end
  end
end
