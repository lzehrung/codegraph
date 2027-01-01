# frozen_string_literal: true

require_relative "world"

# Joins the parser's and the running Ruby's answers into one verdict for each written name:
# its declarations, `outside`, or `unknown` with what a run has shown.
class Verdicts
  Constant = Struct.new(:owner, :name)
  Verdict = Struct.new(:targets, :unknown, :reason, :refusal_ok, :overrides)
  OUTSIDE = Verdict.new([], false, "outside")
  LITERALS = {
    StringNode: String, InterpolatedStringNode: String, XStringNode: String, SymbolNode: Symbol, InterpolatedSymbolNode: Symbol,
    ArrayNode: Array, HashNode: Hash, IntegerNode: Integer, FloatNode: Float, RegularExpressionNode: Regexp,
    InterpolatedRegularExpressionNode: Regexp, RangeNode: Range, NilNode: NilClass, TrueNode: TrueClass, FalseNode: FalseClass
  }.transform_keys { |name| Prism.const_get(name) }.freeze
  # Methods of Module and Kernel whose symbol arguments name a method of the receiver.
  OF_SELF = %i[send __send__ public_send method public_method respond_to? instance_method public_instance_method
               method_defined? public_method_defined? private_method_defined?].freeze
  OF_INSTANCES = %i[private public protected module_function alias_method undef_method remove_method instance_method
                    public_instance_method method_defined? public_method_defined? private_method_defined?].freeze
  OF_CONSTANTS = %i[private_constant public_constant deprecate_constant const_get const_defined? remove_const autoload].freeze
  OF_CLASS = %i[private_class_method public_class_method].freeze
  # Words that make a method which calls the one of the same name on another object.
  DELEGATING = %i[delegate def_delegators def_instance_delegators def_single_delegators def_delegator def_instance_delegator].freeze
  # An object has these writes, and a block that nobody can place can write the same variable.
  SHARED = "a block can write it"

  # `complete`: the project is a program that has run to its end, so what ran is all there is.
  def initialize(world, complete: false)
    @world = world
    @complete = complete
    @files = world.files
    world.prepare(method(:type))
    @constants = {}.compare_by_identity
    @all = @files.flat_map { |file, census| census.sites.map { |site| [file, site] } }
    @file_of = {}.compare_by_identity
    @all.each { |file, site| @file_of[site] = file }
    @verdicts = {}.compare_by_identity
    @methods_named = Hash.new { |hash, key| hash[key] = [] }
    @keywords = Hash.new { |hash, key| hash[key] = [] }
  end

  def answers
    declare_constants
    declare_methods
    @all.each { |_, site| @verdicts[site] ||= judge(site) }
    group_variables("instance") { |site| self_of(site)&.modules }
    group_variables("class-variable") { |site| lexical_module(site)&.then { |mod| [mod] } }
    group_variables("global") { [Object] }
    apply_runs
    follow_runs
    result
  end

  private

  def self_of(site) = @world.self_of(site.context)
  def lexical_module(site) = @world.nesting(site.context).first&.find { |mod| !mod.singleton_class? }
  def unknown(reason) = Verdict.new([], true, reason)

  # Constants
  def declare_constants
    @constant_sites = {}.compare_by_identity
    @constant_names = Hash.new(false)
    @all.each do |_, site|
      next unless site.role == "constant" && site.symbol

      @constant_names[site.name] = true
      constant = resolve(site) or next
      ((@constant_sites[constant.owner] ||= {})[constant.name] ||= []) << site
    end
  end

  # The module that holds the constant which a site names: Ruby's own lookup, step by step.
  def resolve(site)
    @constants.fetch(site) { @constants[site] = find_constant(site) }
  end

  def find_constant(site)
    name = site.name.to_sym
    if site.node.is_a?(Prism::ConstantPathNode)
      return owner_in(Object, name) if site.node.parent.nil?

      parent = type(site.node.parent, site.context)
      return unless Module === parent&.object
      return Constant.new(parent.object, name) if site.symbol && parent.object.const_defined?(name, false)

      return owner_in(parent.object, name, parent.object.equal?(Object))
    end
    nesting, scope = @world.nesting(site.context)
    return unless nesting
    return Constant.new(nesting.first || Object, name) if site.symbol && (nesting.first || Object).const_defined?(name, false)

    owner = nesting.find { |mod| mod.const_defined?(name, false) }
    found = owner ? Constant.new(owner, name) : owner_in(nesting.first || Object, name)
    # The interpreter answers for the same scope: a difference means that this lookup is wrong.
    found if found && value(found).equal?(scope.eval(site.name))
  rescue NameError, LoadError, StandardError
    nil
  end

  def owner_in(mod, name, with_object = true)
    chain = mod.ancestors
    chain |= Object.ancestors if with_object
    chain -= Object.ancestors if !with_object && mod.is_a?(Class)
    owner = chain.find { |each| each.const_defined?(name, false) }
    owner && Constant.new(owner, name)
  end

  def value(constant)
    constant.owner.const_get(constant.name, false)
  rescue Exception # rubocop:disable Lint/RescueException -- an autoloaded library can raise anything
    nil
  end

  def constant_verdict(site)
    constant = resolve(site)
    unless constant
      return @constant_names[site.name] ? unknown("constant not loaded") : OUTSIDE
    end
    sites = @constant_sites[constant.owner]&.[](constant.name)
    file, = constant.owner.const_source_location(constant.name, false)
    return Verdict.new(sites, false, nil, !@world.relative(file)) if sites

    @world.relative(file) && @constant_names[site.name] ? unknown("constant made at run time") : OUTSIDE
  end

  # What an expression certainly is. No guess: nil for everything else.
  def type(node, context)
    case node
    when nil, Prism::SelfNode then @world.self_of(context)
    when *LITERALS.keys then World::Self.new([LITERALS[node.class]], true)
    when Prism::ConstantReadNode, Prism::ConstantPathNode
      site = census(context).by_node[node.node_id]
      constant = site && resolve(site)
      value = constant && value(constant)
      nil.equal?(value) ? nil : @world.object(value)
    when Prism::ParenthesesNode
      body = node.body
      type(body.body.first, context) if body.is_a?(Prism::StatementsNode) && body.body.one?
    when Prism::LocalVariableReadNode
      variable = census(context).by_node[node.node_id]&.variable
      write = variable && !variable.parameter && variable.writes.one? && variable.writes.first
      type(variable.values.first, write.context) if write && variable.values.first
    when Prism::CallNode then type_of_call(node, context)
    end
  end

  def census(context) = @files[@world.context_files[context]]

  def type_of_call(node, context)
    return unless %i[new class freeze].include?(node.name) && !(node.name != :new && node.receiver.nil?)

    who = type(node.receiver, context) or return
    methods, = @world.lookup(who, node.name)
    return unless methods.one? && @world.builtin?(methods.first)
    return who if node.name == :freeze

    if node.name == :class
      return if who.is_object

      return World::Self.new(who.modules.select { |mod| mod.is_a?(Class) && !mod.singleton_class? }.map(&:singleton_class), who.exact)
    end
    made = who.is_object ? [who.object] : who.modules.filter_map { |mod| mod.attached_object if mod.singleton_class? }
    return if made.empty? || !made.all?(Class) || made.intersect?([Class, Module, Struct, Data])

    World::Self.new(made, who.exact)
  end

  # Methods
  def declare_methods
    @all.each do |_, site|
      @methods_named[site.name] << site if site.role == "method"
      @keywords[site.name] << site if site.role == "parameter" && site.variable.keyword
    end
    @made = @world.made_symbols
    @made.each_key { |site| @methods_named[@world.made_name(site)] |= [site] }
    makers = Census::MAKERS | @made.keys.filter_map { |site| site.outer.name if site.outer.is_a?(Prism::CallNode) }
    @perhaps = @all.map(&:last).select { |site| site.symbol == :argument && !@made.key?(site) && may_make?(site, makers) }
      .to_h { |site| [site.name, true] }
  end

  # `let(:size) { 1 }` in code that has not run, or in a module that keeps the block for later: it can define `size`.
  def may_make?(site, makers)
    call = site.outer
    return true if makers.include?(call.name)

    call.receiver.nil? && call.block.is_a?(Prism::BlockNode) && call.arguments.arguments.first.equal?(site.node)
  end

  def judge(site)
    case site.role
    when "parameter", "local" then local(site)
    when "constant" then constant_verdict(site)
    when "method" then Verdict.new(together(site), false)
    when "call" then call(site)
    when "label" then label(site)
    when "symbol" then symbol(site)
    end
  end

  def nobody_defines?(name) = @methods_named[name].empty? && !@perhaps[name]

  # `count += 1` on an object calls the reader and the writer.
  def call(site)
    node = site.node
    who = type(node.receiver, site.context)
    names = node.respond_to?(:read_name) ? [node.read_name, node.write_name] : [node.name]
    first, second = names.map { |name| call_verdict(site, name.name, who) }
    return first if second.nil? || first.unknown
    return second if second.unknown

    Verdict.new(first.targets | second.targets, false, first.reason && second.reason, first.refusal_ok, [*first.overrides, *second.overrides])
  end

  def local(site)
    writes = site.variable.writes
    Verdict.new(writes, false)
  end

  # Every definition of the same method: `def` twice, or once in each arm of a condition.
  def together(site)
    @together ||= begin
      # `def` in the arm of a condition that did not run.
      unused = @all.map(&:last).select { |each| each.role == "method" && !@world.owned?(each) }.group_by { |each| [each.context.__id__, each.name] }
      @world.definitions.each_with_object({}.compare_by_identity) do |sites, table|
        sites |= sites.flat_map { |each| unused.fetch([each.context.__id__, each.name], []) }
        sites.each { |each| (table[each] ||= []).concat(sites).uniq!(&:__id__) }
      end.tap { |table| join_forwarders(table) }
    end
    @together[site] || [site]
  end

  # `helper_method :size` makes a method elsewhere that calls the `size` of this class: one name for both. The `size` of
  # `Struct.new(:size)` is another one.
  def join_forwarders(table)
    @world.makers.each do |site, owners|
      here = self_of(site)&.object
      next unless site.outer.is_a?(Prism::CallNode) && site.outer.receiver.nil? && Module === here && owners.none? { |owner| here <= owner || here.singleton_class <= owner }

      named = @world.method_of(here, site.name.to_sym)&.then { |method| @world.written(method) }
      next unless named.is_a?(Array)

      all = [site, *named.map(&:last)].flat_map { |each| table[each] || [each] }.uniq(&:__id__)
      all.each { |each| table[each] = all }
    end
  end

  def call_verdict(site, name, who)
    return OUTSIDE if nobody_defines?(site.name) && name != "new"
    return unknown("receiver") unless who

    name = :initialize if (constructs = name == "new" && constructs?(who))
    who = World::Self.new(who.is_object ? [who.object] : who.modules.map(&:attached_object), who.exact) if constructs
    verdict = own_script(site, found(who, name.to_sym))
    verdict.refusal_ok = true if constructs && verdict.targets.any?
    verdict = OUTSIDE if constructs && verdict.targets.empty? && !verdict.unknown
    verdict
  end

  # Two scripts can each have a method `run` outside of any class. Loading both here says nothing about them.
  def own_script(site, verdict)
    files = verdict.targets.map { |target| @file_of[target] }
    return verdict if files.uniq.size < 2 || verdict.targets.any? { |target| target.role != "method" || target.context.kind != :program }

    own = verdict.targets.select { |target| @file_of[target] == @file_of[site] }
    own.any? ? Verdict.new(own, false) : unknown("several scripts")
  end

  def constructs?(who)
    methods, = @world.lookup(who, :new)
    # `new` of a Struct is its own, and calls `initialize` as that of Class does.
    methods.one? && @world.builtin?(methods.first) && who.modules.all? { |mod| mod.singleton_class? && Class === mod.attached_object }
  end

  def found(who, name)
    methods, overrides = @world.lookup(who, name)
    return unknown("no such method") if methods.empty?

    lists = methods.map { |method| @world.written(method) }
    return unknown("made at run time") if lists.include?(nil)

    targets = lists.reject { |list| list == :outside }.flatten(1).map(&:last).uniq(&:__id__)
    more = overrides.filter_map { |method| @world.written(method) }.grep(Array).flatten(1).map(&:last)
    return unknown("overridden in the project") if targets.empty? && more.any?
    return OUTSIDE if targets.empty?

    Verdict.new(targets.flat_map { |target| together(target) }.uniq(&:__id__), false, nil, lists.include?(:outside), who.exact ? nil : more)
  end

  # `f(size: 1)`: the parameter of the method that is called.
  def label(site)
    return OUTSIDE if @keywords[site.name].empty?

    call = site.outer
    return unknown("keyword of super") unless call.is_a?(Prism::CallNode)

    callee = callee_of(site)
    return unknown("receiver") if callee.nil? || callee.unknown

    parameters = keywords_of(site, callee)
    parameters.any? ? Verdict.new(parameters, false) : OUTSIDE
  end

  # `f(size:)` names the variable, and the parameter as well. If nobody can prove the call, a list of any parameter of the
  # name can have the place or leave it out. `delegate :size, to: :box` also names the method of another object, whose
  # class the text does not say.
  def besides(site)
    return [[], @methods_named[site.name] - [site]] if @made.key?(site) && delegates?(site.outer)
    return [[], []] unless site.symbol == :shorthand

    keyword = label(site)
    keyword.unknown && keyword.targets.empty? ? [[], @keywords[site.name]] : [keyword.targets, []]
  end

  def delegates?(call) = call.is_a?(Prism::CallNode) && DELEGATING.include?(call.name)

  def callee_of(site)
    call = census(site.context).by_node[site.outer.node_id] or return
    @verdicts[call] ||= judge(call)
  end

  def keywords_of(site, callee)
    methods = callee.targets.select { |target| target.role == "method" }
    @keywords[site.name].select { |each| methods.any? { |target| each.context.node.equal?(target.node) } }
  end

  def symbol(site)
    return Verdict.new(together(site), false) if @made.key?(site)
    return constant_symbol(site) if site.symbol == :argument && OF_CONSTANTS.include?(site.outer.name)
    return OUTSIDE if nobody_defines?(site.name) && !site.name.start_with?("@", "$")
    return unknown("symbol") unless site.outer && %i[argument aliased].include?(site.symbol)

    who = named_by(site) or return unknown("symbol")
    found(who, site.name.to_sym)
  end

  # `private_constant :LIMIT`
  def constant_symbol(site)
    who = type(site.outer.receiver, site.context)&.object
    return OUTSIDE unless @constant_names[site.name]
    return unknown("symbol") unless Module === who && who.const_defined?(site.name, false)

    sites = @constant_sites[who]&.[](site.name.to_sym)
    sites ? Verdict.new(sites, false) : unknown("constant made at run time")
  end

  def named_by(site)
    call = site.outer
    here = self_of(site)
    instances = Module === here&.object ? World::Self.new([here.object], false) : nil
    return instances unless call.is_a?(Prism::CallNode)

    who = type(call.receiver, site.context) or return
    methods, = @world.lookup(who, call.name)
    return unless methods.any? && methods.all? { |method| @world.builtin?(method) }
    return who if OF_SELF.include?(call.name) || OF_CLASS.include?(call.name)
    return unless OF_INSTANCES.include?(call.name) && Module === who.object

    World::Self.new([who.object], false)
  end

  # Variables of objects have no declaration: each write is one. Two classes share a variable if one object can be both.
  def group_variables(role)
    @variables ||= {}
    @all.map(&:last).select { |site| site.role == role }.group_by(&:name).each do |name, sites|
      groups = []
      strangers = []
      sites.each do |site|
        modules = yield(site)
        next strangers << site unless modules

        shared, groups = groups.partition { |group, _| modules.any? { |mod| group.any? { |other| related?(mod, other) } } }
        groups << [shared.flat_map(&:first) | modules, shared.flat_map(&:last) << site]
      end
      groups.each do |modules, members|
        writes = members.select { |site| site.symbol == :write }
        perhaps, ran = writes_in_blocks(strangers, modules, members)
        verdict = writes.empty? && perhaps.empty? ? OUTSIDE : Verdict.new(writes | ran, perhaps.any?, reason_of(writes, perhaps, ran))
        members.each { |site| @verdicts[site] = verdict }
      end
      share_in_blocks(strangers, groups)
      @variables[name] = groups
    end
  end

  # Writes in blocks that nobody can place, if their `self` can be an object of these modules; and those that a run has shown.
  def writes_in_blocks(sites, modules, members)
    bodies = members.map { |site| @world.body(site.context) }.compact
    perhaps, ran = [], []
    sites.each do |site|
      next unless site.symbol == :write

      shown = @world.classes_of_block(site.context).any? { |mod| modules.any? { |other| mod <= other } }
      ran << site if shown
      near = shown || bodies.any? { |body| body.equal?(@world.body(site.context)) } ||
             @world.around(site.context).any? { |mod| modules.any? { |other| related?(mod, other) } }
      perhaps << site if near
    end
    [perhaps, ran]
  end

  def reason_of(writes, perhaps, ran)
    return if perhaps.empty?
    return SHARED if writes.any?

    ran.any? ? "ran" : "self"
  end

  # A run shows for which classes a block ran, and so which writes it shares.
  def share_in_blocks(sites, groups)
    classes = sites.to_h { |site| [site.__id__, @world.classes_of_block(site.context)] }
    sites.each do |site|
      own = classes[site.__id__]
      near = sites.select { |each| classes[each.__id__].intersect?(own) }
      near += groups.select { |modules, _| own.any? { |mod| modules.any? { |other| mod <= other } } }.flat_map(&:last)
      writes = near.select { |each| each.symbol == :write }
      @verdicts[site] = Verdict.new(writes, true, writes.any? ? "ran" : "self")
    end
  end

  def related?(one, other)
    return true if one == other || one <= other || other <= one
    return false if one.is_a?(Class) && other.is_a?(Class)

    @world.users(one).intersect?(@world.users(other))
  end

  # A run proves a target. It never proves that there is no other one.
  def apply_runs
    @confirmed = 0
    @conflicts = []
    @world.ran_calls.each do |site, targets|
      verdict = @verdicts[site]
      targets = targets.flat_map { |target| together(target) }.uniq(&:__id__)
      if verdict.unknown
        verdict = @verdicts[site] = Verdict.new([], true, "ran") unless verdict.reason == "ran"
        verdict.targets |= targets
        verdict.unknown = !@complete
      elsif verdict.overrides && verdict.targets.any?
        # A test can make a subclass that overrides the method.
        @confirmed += 1 if targets.intersect?(verdict.targets)
        verdict.overrides.concat(targets - verdict.targets)
      elsif targets.any? { |target| verdict.targets.none? { |each| each.equal?(target) } }
        # The two referees disagree.
        @conflicts << site
        @verdicts[site] = Verdict.new(targets, true, "a run disagrees")
      else
        @confirmed += 1
      end
    end
  end

  # What a run says about names beside the calls: the keywords of a method that ran, and a method that a block found.
  def follow_runs
    @all.each do |_, site|
      verdict = @verdicts[site]
      next unless verdict.unknown && verdict.targets.empty?

      if site.role == "label" && site.outer.is_a?(Prism::CallNode)
        callee = callee_of(site)
        parameters = callee&.unknown ? keywords_of(site, callee) : []
        @verdicts[site] = Verdict.new(parameters, true, "ran") if parameters.any?
      elsif site.role == "call" && site.node.receiver.nil? && site.node.is_a?(Prism::CallNode)
        methods = @world.classes_of_block(site.context).map { |mod| @world.method_of(mod, site.node.name) }
        @verdicts[site] = unknown("ran outside") if methods.any? && methods.all? { |method| method && @world.written(method) == :outside }
      end
    end
  end

  def result
    table = @files.keys
    index = table.each_with_index.to_h
    at = ->(site) { [index[@file_of[site]], *site.at] }
    # Hundreds of names can share the hundreds of places of one module, so each list is written once.
    sets = {}
    known = {}.compare_by_identity
    list = ->(sites) { known[sites] ||= sites.map(&at).sort }
    set = ->(sites) { sets[list.(sites)] ||= sets.size }
    optional = Hash.new { |hash, key| hash[key] = [] }
    sites = @all.map do |_, site|
      verdict = @verdicts[site]
      also, perhaps = besides(site)
      [*verdict.overrides, *perhaps].each { |other| optional[other.__id__] << at.(site) }
      {
        at: at.(site), name: site.name, role: declares?(site) ? "decl" : site.role, targets: set.(verdict.targets), unknown: verdict.unknown || nil,
        alternates: set.(also), reason: declares?(site) ? site.role : verdict.reason, refusalOk: verdict.refusal_ok || nil, declares: declares?(site) || nil
      }.compact
    end
    declarations = @all.filter_map do |_, site|
      next unless declares?(site)

      others = @verdicts[site].targets.reject { |each| each.equal?(site) }.map(&at)
      { at: at.(site), optional: (others + optional[site.__id__]).uniq.sort }
    end
    {
      files: table, sets: sets.keys, sites:, declarations:, relations: relations(list), disagreements: @conflicts.map(&at),
      confirmed: @confirmed, errors: @world.errors
    }
  end

  # Names that belong together: `attr_reader :size` and `@size`, a method and the one it overrides, a class and its file.
  def relations(list)
    found = @made.keys.filter_map do |site|
      next unless site.outer.is_a?(Prism::CallNode) && %i[attr_reader attr_writer attr_accessor].include?(site.outer.name)

      owner = self_of(site)&.object
      variables = @variables.fetch("@#{site.name}", []).select { |modules, _| modules.any? { |mod| Module === owner && related?(mod, owner) } }
      ["reader", list.([site]), list.(variables.flat_map(&:last))] if variables.any?
    end
    # A method and what it replaces need one name. Without a written place, the library or Ruby itself calls it.
    @world.replaced.each do |sites, replaced|
      found << ["override", list.(sites), replaced == :outside ? [] : list.(replaced.map(&:last))]
    end
    @world.promised.each do |file, name|
      site = @files[file]&.sites&.find do |each|
        each.role == "constant" && each.symbol && (constant = resolve(each)) && "#{constant.owner.name}::#{constant.name}".delete_prefix("Object::") == name
      end
      found << ["file", list.(@verdicts[site].targets), []] if site
    end
    found.uniq.sort
  end

  def declares?(site)
    case site.role
    when "method", "parameter" then true
    when "constant" then site.symbol && !@verdicts[site].unknown
    when "local" then site.variable.writes.first.equal?(site)
    when "symbol", "label" then @made.key?(site)
    else
      verdict = @verdicts[site]
      (!verdict.unknown || verdict.reason == SHARED) && verdict.targets.first.equal?(site)
    end
  end
end
