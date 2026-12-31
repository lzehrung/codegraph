# frozen_string_literal: true

# Whether a method runs the block it is given with the `self` of the code around the block.
class Blocks
  # Ruby's own methods that run a block with another `self`.
  REBINDING = %i[instance_eval instance_exec class_eval class_exec module_eval module_exec
                 define_method define_singleton_method refine].freeze
  HARMLESS = %i[call yield === [] arity parameters nil? lambda? source_location hash object_id].freeze

  # Library code that keeps the block in an object or a variable, and only ever calls it. Read by a person.
  READ = [%r{/3\.4\.0/delegate\.rb\z}, %r{/psych/nodes/node\.rb\z}, %r{/parallel-[\d.]+/lib/parallel\.rb\z},
          %r{/regexp_parser/expression/methods/traverse\.rb\z}].freeze

  def initialize(world)
    @world = world
    @facts = {}
    @names = {}
  end

  def keeps_self?(name, methods)
    pending = [[name, methods]]
    visited = {}
    until pending.empty?
      name, methods = pending.pop
      next if visited[name]

      visited[name] = true
      methods ||= @names[name] ||= @world.named(name)
      # Nobody defines it, so `method_missing` takes the block.
      return false if methods.empty? || REBINDING.include?(name)

      methods.each do |method|
        file, line = method.source_location
        next if @world.builtin?(method) || READ.any? { |read| read.match?(file) }

        passed = facts(file)[line]
        passed = evaluated(method) if passed.nil?
        return false unless passed

        passed.each { |callee| pending << [callee, nil] }
      end
    end
    true
  end

  # line of each `def` => the methods it passes its block on to, or false if the block gets away.
  def facts(file)
    @facts[file] ||= begin
      visitor = Uses.new
      visitor.visit(Prism.parse_file(file).value) if File.file?(file)
      visitor.table
    end
  end

  # A method that a library made from a string, as `delegate` does: Ruby has kept the string.
  def evaluated(method)
    lines = RubyVM::InstructionSequence.of(method)&.script_lines or return
    visitor = Uses.new
    visitor.visit(Prism.parse(lines.join).value)
    visitor.named[method.original_name]
  end

  class Uses < Prism::Visitor
    attr_reader :table, :named

    def initialize
      super
      @table = {}
      @named = {}
      @open = []
    end

    def visit_def_node(node)
      @named[node.name] = body(node.parameters, node) { super }
    end

    # `define_method(name) { |*rest, &block| ... }`
    def made(call, block)
      name = call.arguments.arguments.first
      body(block.parameters.parameters, block, name.is_a?(Prism::LocalVariableReadNode) ? name.name : nil) { visit(block.body) }
    end

    def body(parameters, node, own_name = nil)
      block = parameters&.block
      name = block.is_a?(Prism::BlockParameterNode) ? (block.name || :&) : nil
      @open.push([name, [], true, own_name])
      yield
      _, passed, kept = @open.pop
      @table[node.location.start_line] = kept && passed
    end

    def visit_local_variable_read_node(node) = escape(node.name)
    def visit_local_variable_write_node(node) = (super; escape(node.name))

    def visit_call_node(node)
      own = @open.last&.first
      receiver = node.receiver
      visit(receiver) unless HARMLESS.include?(node.name) && block?(receiver, own)
      visit(node.arguments)
      block = node.block
      if block.is_a?(Prism::BlockArgumentNode) && (block.expression.nil? || block?(block.expression, own))
        pass_on(node)
      elsif node.name == :define_method && block.is_a?(Prism::BlockNode) && node.arguments && block.parameters.is_a?(Prism::BlockParametersNode)
        made(node, block)
      else
        visit(block)
      end
      pass(node.name) if node.arguments&.arguments&.any?(Prism::ForwardingArgumentsNode)
    end

    def visit_super_node(node)
      visit(node.arguments)
      visit(node.block) unless node.block.is_a?(Prism::BlockArgumentNode)
    end

    def visit_if_node(node) = condition(node)
    def visit_unless_node(node) = condition(node)

    private

    def block?(node, name) = node.is_a?(Prism::LocalVariableReadNode) && node.name == name

    def condition(node)
      own = @open.last&.first
      node.compact_child_nodes.each { |child| visit(child) unless child.equal?(node.predicate) && block?(child, own) }
    end

    def pass_on(node)
      return pass(node.name == :new ? :initialize : node.name) unless %i[send __send__ public_send].include?(node.name)

      name = node.arguments&.arguments&.first
      return pass(name.unescaped.to_sym) if name.is_a?(Prism::SymbolNode)

      # To the method of its own name: that adds nothing.
      own = @open.last && name.is_a?(Prism::LocalVariableReadNode) && @open.last[3] == name.name
      @open.last[2] = false if @open.last && !own
    end

    def pass(name) = @open.last&.at(1)&.push(name)

    def escape(name)
      entry = @open.last
      entry[2] = false if entry && entry[0] == name
    end
  end
end
